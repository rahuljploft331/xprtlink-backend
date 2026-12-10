import { createHash } from "node:crypto";
import { getDb } from "@xprtlink/shared/db";
import { logger } from "@xprtlink/shared/lib/logger.js";
const log = logger.child({ module: "billingService" });
import { google } from "googleapis";
import {
  toEarningsEntryDto,
  toExpertPayoutDto,
  toExpertSubscriptionDto,
  toPaymentMethodDto,
  toSubscriptionPlanDto,
  toTransactionDto,
} from "@xprtlink/shared/mappers/billing.mapper.js";
import { AppError, badRequest, conflict, forbidden, notFound } from "@xprtlink/shared/utils/errors.js";
import { parsePagination, paginatedResult } from "@xprtlink/shared/utils/pagination.js";
import * as stripeSvc from "./stripeService.js";
import { internalPost } from "@xprtlink/shared/lib/internalFetch.js";
import {
  computeConsultationChargeCents,
  computeConsultationCommissionCents,
  CONSULTATION_COMMISSION_RATE,
  consultationHoldMinimumCents,
} from "@xprtlink/shared/lib/consultationBilling.js";
import { sendEmail, renderEmailTemplate, escapeHtml } from "@xprtlink/shared/lib/email.js";
import { isWebsitePlansEnabled } from "@xprtlink/shared/lib/websitePlans.js";
import { getSupportEmail, supportLinkHtml } from "@xprtlink/shared/lib/supportEmail.js";
import { buildConsultationInvoiceEmail } from "@xprtlink/shared/lib/consultationInvoice.js";
import { PAYOUT_SCHEDULE_DEFAULT_DAYS } from "@xprtlink/shared/contracts/settings.schema.js";
import { getMessage } from "@xprtlink/shared/utils/messages.js";
import { fetchAppleState, fetchGoogleState, getManagementUrl, getWebManagementUrl, isStoreManaged, reconcileSubscription } from "./subscriptionStore.js";
import { ENTITLED_STATUSES, IN_APP_STORES, PLAN_CHANGE, SUBSCRIPTION_ERROR, comparePlans, evaluatePlanChange, hasActiveEntitlement } from "./subscriptionRules.js";
import { logSubscriptionEvent } from "./subscriptionLog.js";
import { buildPortalProducts } from "./portalProducts.js";
import { findForeignOwner, managedOnWebError, ownedByAnotherAccountError, ownerHasLiveEntitlement, transferAllowed } from "./subscriptionOwnership.js";
import { customerDisplayName, toIso } from "@xprtlink/shared/mappers/common.js";
import { expertDisplayName } from "@xprtlink/shared/mappers/expert.mapper.js";

export {
  computeConsultationChargeCents,
  computeConsultationCommissionCents,
  CONSULTATION_COMMISSION_RATE,
};

export async function listPaymentMethods(auth) {
  const rows = await getDb().paymentMethod.findMany({
    where: { customerProfileId: auth.customerProfileId },
    orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
  });
  return rows.map(toPaymentMethodDto);
}

export async function addPaymentMethod(auth, body) {
  const db = getDb();

  // 1. Lookup customer profile with user info
  const customerProfile = await db.customerProfile.findUnique({
    where: { id: auth.customerProfileId },
    include: { user: true },
  });

  // 2. Create Stripe Customer if not already created
  let stripeCustomerId = customerProfile.stripeCustomerId;
  if (!stripeCustomerId) {
    let newStripeCustomerId;
    try {
      // The DB column is the source of truth for the profile's Stripe customer; never reuse
      // an email-matched customer that may belong to another profile.
      const stripeCustomer = await stripeSvc.createStripeCustomer({
        email: customerProfile.user.email,
        name: `${customerProfile.firstName} ${customerProfile.lastName}`,
        metadata: { customerProfileId: auth.customerProfileId },
      });
      newStripeCustomerId = stripeCustomer.id;
    } catch (err) {
      throw { statusCode: 502, code: "STRIPE_CUSTOMER_CREATION_FAILED", message: err.message };
    }

    try {
      await db.customerProfile.update({
        where: { id: auth.customerProfileId },
        data: { stripeCustomerId: newStripeCustomerId },
      });
      stripeCustomerId = newStripeCustomerId;
    } catch (dbErr) {
      // Concurrent request already wrote a stripeCustomerId — read it back instead of crashing.
      if (dbErr.code === "P2002") {
        const refreshed = await db.customerProfile.findUnique({
          where: { id: auth.customerProfileId },
          select: { stripeCustomerId: true },
        });
        stripeCustomerId = refreshed.stripeCustomerId;
        if (stripeCustomerId) {
          log.warn(`[billing] Concurrent Stripe customer creation race resolved — using existing ${stripeCustomerId}`);
        } else {
          // The unique constraint tripped because the email-matched Stripe customer already belongs
          // to another profile (same email on two accounts). Give this profile its own customer.
          try {
            const own = await stripeSvc.createStripeCustomer({
              email: customerProfile.user.email,
              name: `${customerProfile.firstName} ${customerProfile.lastName}`,
              metadata: { customerProfileId: auth.customerProfileId },
            });
            await db.customerProfile.update({
              where: { id: auth.customerProfileId },
              data: { stripeCustomerId: own.id },
            });
            stripeCustomerId = own.id;
          } catch (err) {
            throw { statusCode: 502, code: "STRIPE_CUSTOMER_CREATION_FAILED", message: err.message };
          }
        }
      } else {
        throw { statusCode: 502, code: "STRIPE_CUSTOMER_CREATION_FAILED", message: dbErr.message };
      }
    }
  }

  // 3. Attach PaymentMethod to Stripe Customer. A card that is not on the customer can never
  //    be charged, so a failure must not leave a saved card behind (except pm_card_* test tokens).
  try {
    await stripeSvc.attachPaymentMethod({
      stripePaymentMethodId: body.stripePaymentMethodId,
      stripeCustomerId,
    });
  } catch (attachErr) {
    if (!body.stripePaymentMethodId.startsWith("pm_card_")) {
      throw { statusCode: 502, code: "STRIPE_ATTACH_FAILED", message: attachErr.message };
    }
    log.warn(`[billing] Stripe attach PM failed (non-fatal, test token): ${attachErr.message}`);
  }

  // 4. Persist locally — upsert to avoid duplicate stripe_payment_method_id constraint errors
  //    (Stripe may resend the same payment method token on retries or duplicate client calls)
  if (body.setDefault) {
    await db.paymentMethod.updateMany({
      where: { customerProfileId: auth.customerProfileId },
      data: { isDefault: false },
    });
  }

  // Attempt to fetch real card metadata from Stripe (falls back to client-supplied values).
  // Fetched up front so the fingerprint is available for card-level dedup below.
  let brand = body.brand;
  let last4 = body.last4;
  let expMonth = body.expMonth;
  let expYear = body.expYear;
  let fingerprint = null;
  try {
    const pmDetails = await stripeSvc.retrievePaymentMethod({ stripePaymentMethodId: body.stripePaymentMethodId });
    if (pmDetails?.card) {
      brand = pmDetails.card.brand || brand;
      last4 = pmDetails.card.last4 || last4;
      expMonth = pmDetails.card.exp_month || expMonth;
      expYear = pmDetails.card.exp_year || expYear;
      fingerprint = pmDetails.card.fingerprint || null;
    }
  } catch (err) {
    // Non-fatal — use client-supplied values (test mode pm_card_* may not be retrievable)
    log.warn(`[billing] Stripe retrieve PM metadata failed (non-fatal): ${err.message}`);
  }

  // Dedup: match on the same Stripe token (idempotent retries) OR the same card
  // fingerprint (same physical card re-tokenized into a different pm_... token).
  const existing = await db.paymentMethod.findFirst({
    where: {
      customerProfileId: auth.customerProfileId,
      OR: [
        { stripePaymentMethodId: body.stripePaymentMethodId },
        ...(fingerprint ? [{ fingerprint }] : []),
      ],
    },
  });

  if (existing) {
    // If this is the exact same Stripe token, treat as idempotent and return it
    // (optionally promoting it to default). A fingerprint-only match means the
    // customer is trying to add a card they already saved — reject it.
    if (existing.stripePaymentMethodId !== body.stripePaymentMethodId) {
      throw conflict("paymentMethodDuplicateCard");
    }
    if (body.setDefault && !existing.isDefault) {
      const updated = await db.paymentMethod.update({
        where: { id: existing.id },
        data: { isDefault: true },
      });
      return toPaymentMethodDto(updated);
    }
    return toPaymentMethodDto(existing);
  }

  const isFirst = (await db.paymentMethod.count({ where: { customerProfileId: auth.customerProfileId } })) === 0;

  const method = await db.paymentMethod.create({
    data: {
      customerProfileId: auth.customerProfileId,
      stripePaymentMethodId: body.stripePaymentMethodId,
      fingerprint,
      brand,
      last4,
      expMonth,
      expYear,
      isDefault: body.setDefault ?? isFirst,
    },
  });

  return toPaymentMethodDto(method);
}

export async function removePaymentMethod(auth, methodId) {
  const db = getDb();
  const method = await db.paymentMethod.findFirst({
    where: { id: methodId, customerProfileId: auth.customerProfileId },
  });
  if (!method) throw notFound("paymentMethodNotFound");

  // Detach from Stripe (non-fatal — local record is still deleted regardless)
  try {
    await stripeSvc.detachPaymentMethod({ stripePaymentMethodId: method.stripePaymentMethodId });
  } catch (err) {
    log.warn(`[billing] Stripe detach PM failed (non-fatal): ${err.message}`);
  }

  await db.paymentMethod.delete({ where: { id: method.id } });

  if (method.isDefault) {
    const next = await db.paymentMethod.findFirst({
      where: { customerProfileId: auth.customerProfileId },
      orderBy: { createdAt: "desc" },
    });
    if (next) {
      await db.paymentMethod.update({
        where: { id: next.id },
        data: { isDefault: true },
      });
    }
  }

  return { removed: true };
}

export async function setDefaultPaymentMethod(auth, methodId) {
  const db = getDb();
  
  const method = await db.paymentMethod.findFirst({
    where: { id: methodId, customerProfileId: auth.customerProfileId },
  });
  if (!method) throw notFound("paymentMethodNotFound");

  await db.paymentMethod.updateMany({
    where: { customerProfileId: auth.customerProfileId },
    data: { isDefault: false },
  });

  const updated = await db.paymentMethod.update({
    where: { id: methodId },
    data: { isDefault: true },
  });

  return toPaymentMethodDto(updated);
}

/** Consultation states in which the customer may (re)place the pre-call hold. */
const HOLDABLE_STATUSES = ["requested", "ringing"];

/** Consultation states whose hold must be released rather than captured. */
const HOLD_RELEASE_STATUSES = ["declined", "canceled", "failed"];

const NOTIFICATION_URL = () => process.env.NOTIFICATION_SERVICE_URL ?? "http://localhost:4007";

/** Commission rate (fraction) from platform settings; tolerant of string rows. */
async function getCommissionRate(db) {
  const row = await db.platformSetting.findUnique({ where: { key: "commissionPercent" } });
  const percent = Number(row?.value);
  return row && Number.isFinite(percent) && percent >= 0 && percent <= 100
    ? percent / 100
    : CONSULTATION_COMMISSION_RATE;
}

/** Stripe returns related objects as ids unless expanded. */
function stripeId(value) {
  return typeof value === "string" ? value : value?.id ?? null;
}

export async function holdConsultationFunds(auth, consultationId, body) {
  const db = getDb();

  const consultation = await db.consultation.findFirst({
    where: { id: consultationId, customerId: auth.customerProfileId },
    include: { expert: true },
  });
  if (!consultation) throw notFound("consultationNotFound");
  if (consultation.billingStatus === "charged") throw conflict("consultationAlreadyPaid", "ALREADY_PAID");
  // A hold only makes sense before the expert accepts; after that the call is
  // settled from the existing hold, and a terminal consultation must not hold funds.
  if (!HOLDABLE_STATUSES.includes(consultation.status)) {
    throw badRequest("consultationNotHoldable", "INVALID_STATUS");
  }

  // Retrieve customer with stripeCustomerId
  const customerProfile = await db.customerProfile.findUnique({
    where: { id: auth.customerProfileId },
  });
  if (!customerProfile.stripeCustomerId) {
    throw badRequest("noStripeCustomerFound", "NO_STRIPE_CUSTOMER");
  }

  let paymentMethod;
  if (body.paymentMethodId) {
    paymentMethod = await db.paymentMethod.findFirst({
      where: { id: body.paymentMethodId, customerProfileId: auth.customerProfileId },
    });
  } else {
    paymentMethod = await db.paymentMethod.findFirst({
      where: { customerProfileId: auth.customerProfileId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    });
  }
  if (!paymentMethod) throw notFound("paymentMethodNotFound");

  // Listed rate is per 30 minutes. Hold one block, or $30, whichever is larger.
  const serverMinimumCents = consultationHoldMinimumCents(consultation.ratePerMinuteCents);
  const estimatedCents = Math.max(body.estimatedCents || 0, serverMinimumCents);

  let holdResult;
  try {
    holdResult = await stripeSvc.createPreAuthHold({
      customerStripeId: customerProfile.stripeCustomerId,
      stripePaymentMethodId: paymentMethod.stripePaymentMethodId,
      amountCents: estimatedCents,
      currency: consultation.expert?.currency || "USD",
      metadata: { consultationId, customerProfileId: auth.customerProfileId },
      consultationId,
    });
  } catch (err) {
    // 402, not 5xx: the error handler hides 5xx messages, and the customer needs
    // Stripe's reason (e.g. "Your card was declined.") to pick another card.
    throw new AppError(err.message, { statusCode: 402, code: "HOLD_FAILED" });
  }

  // Persist the PaymentIntent ID on the consultation so room_close can capture it
  await db.consultation.update({
    where: { id: consultationId },
    data: { stripePaymentIntentId: holdResult.id, holdReleasedAt: null },
  });

  // A re-hold (new card / retry) supersedes the previous authorization — release
  // it so the customer is never holding two amounts for one consultation.
  const previousPaymentIntentId = consultation.stripePaymentIntentId;
  if (previousPaymentIntentId && previousPaymentIntentId !== holdResult.id) {
    stripeSvc
      .cancelPaymentIntent(previousPaymentIntentId, { reason: "duplicate" })
      .catch((err) => log.error(`[billing] release superseded hold ${previousPaymentIntentId} failed: ${err.message}`));
  }

  return {
    consultationId,
    holdStatus: holdResult.status,
    stripePaymentIntentId: holdResult.id,
    amountCents: estimatedCents,
    authorized: true,
  };
}

/**
 * Collect `amountCents` for a consultation from Stripe.
 *
 *   1. Capture the pre-call hold, up to what it can cover (amount_capturable).
 *      If the hold was already captured (a retry after the DB write failed),
 *      count what Stripe actually received instead of capturing again.
 *   2. Charge any remainder off-session — the call ran past the hold, or the
 *      hold expired/was cancelled. Card preference: the card the customer chose
 *      (manual pay) → the hold's card → the customer's default card.
 *
 * Every Stripe call is idempotency-keyed on the consultation and amounts, so a
 * retry can never double-charge.
 *
 * @returns {Promise<{payments: Array<{paymentIntentId:string, amountCents:number, kind:string}>, collectedCents:number, shortfallCents:number, error: Error|null}>}
 */
async function collectConsultationPayment({ consultation, amountCents, currency, explicitCard }) {
  const payments = [];
  let collectedCents = 0;
  let lastError = null;
  let holdPi = null;

  if (consultation.stripePaymentIntentId) {
    try {
      holdPi = await stripeSvc.retrievePaymentIntent(consultation.stripePaymentIntentId);
      if (holdPi.status === "requires_capture") {
        const toCapture = Math.min(amountCents, holdPi.amount_capturable);
        try {
          holdPi = await stripeSvc.capturePaymentIntent({
            paymentIntentId: holdPi.id,
            amountToCaptureCents: toCapture,
          });
        } catch (err) {
          lastError = err;
          // A concurrent or earlier capture may have landed — re-read before giving up.
          holdPi = await stripeSvc.retrievePaymentIntent(holdPi.id);
        }
      }
      if (holdPi.status === "succeeded" && holdPi.amount_received > 0) {
        payments.push({ paymentIntentId: holdPi.id, amountCents: holdPi.amount_received, kind: "hold_capture" });
        collectedCents += holdPi.amount_received;
      }
    } catch (err) {
      lastError = err;
      log.error(`[billing] hold capture for ${consultation.id} failed: ${err.message}`);
    }
  }

  const remainderCents = amountCents - collectedCents;
  if (remainderCents >= 50) {
    let card = explicitCard ?? null;
    if (!card && stripeId(holdPi?.customer) && stripeId(holdPi?.payment_method)) {
      card = {
        customerStripeId: stripeId(holdPi.customer),
        stripePaymentMethodId: stripeId(holdPi.payment_method),
      };
    }
    if (!card) card = await loadDefaultCard(consultation.customerId);

    if (card) {
      try {
        const extra = await stripeSvc.createAndConfirmPaymentIntent({
          customerStripeId: card.customerStripeId,
          stripePaymentMethodId: card.stripePaymentMethodId,
          amountCents: remainderCents,
          currency,
          metadata: {
            consultationId: consultation.id,
            customerProfileId: consultation.customerId,
            kind: collectedCents > 0 ? "overage" : "direct",
          },
          idempotencyKey: `charge_${consultation.id}_${card.stripePaymentMethodId}_${collectedCents}_${remainderCents}`,
        });
        if (extra.status === "succeeded") {
          payments.push({
            paymentIntentId: extra.id,
            amountCents: remainderCents,
            kind: collectedCents > 0 ? "overage" : "direct",
          });
          collectedCents += remainderCents;
        } else {
          lastError = new Error(`PaymentIntent ${extra.id} is ${extra.status}`);
        }
      } catch (err) {
        lastError = err;
        log.error(`[billing] off-session charge of ${remainderCents}¢ for ${consultation.id} failed: ${err.message}`);
      }
    } else if (!lastError) {
      lastError = new Error("No capturable hold and no card on file");
    }
  } else if (remainderCents > 0) {
    log.info(
      `[billing] remainder of ${remainderCents}¢ for ${consultation.id} is below Stripe minimum ($0.50) — skipping off-session charge`
    );
  }

  return { payments, collectedCents, shortfallCents: amountCents - collectedCents, error: lastError };
}

/** The customer's default saved card, or null when they have none on Stripe. */
async function loadDefaultCard(customerProfileId) {
  const db = getDb();
  const [customerProfile, paymentMethod] = await Promise.all([
    db.customerProfile.findUnique({ where: { id: customerProfileId }, select: { stripeCustomerId: true } }),
    db.paymentMethod.findFirst({
      where: { customerProfileId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    }),
  ]);
  if (!customerProfile?.stripeCustomerId || !paymentMethod) return null;
  return {
    customerStripeId: customerProfile.stripeCustomerId,
    stripePaymentMethodId: paymentMethod.stripePaymentMethodId,
  };
}

/**
 * The single settlement path for a finished consultation — used by room_close
 * capture, the retry sweep, and the customer's manual pay. Idempotent: a
 * consultation that already has a charge is skipped.
 */
async function settleConsultation(consultationId, { durationSeconds, explicitCard = null, source }) {
  const db = getDb();

  const consultation = await db.consultation.findUnique({
    where: { id: consultationId },
    include: { expert: true, charge: true },
  });

  if (!consultation) {
    log.warn(`[billing] settleConsultation: consultation ${consultationId} not found`);
    return { skipped: true, reason: "not_found" };
  }

  if (["charged", "refunded"].includes(consultation.billingStatus) || consultation.charge) {
    log.info(`[billing] settleConsultation: ${consultationId} already charged — skipping`);
    return { skipped: true, reason: "already_charged" };
  }

  // Same helper for every path — they must never round differently.
  const amountCents = computeConsultationChargeCents(consultation, durationSeconds);

  if (amountCents <= 0) {
    log.info(`[billing] settleConsultation: ${consultationId} — zero amount, skipping charge`);
    return { skipped: true, reason: "zero_amount" };
  }

  const currency = consultation.expert?.currency || "USD";
  const rate = await getCommissionRate(db);
  const collection = await collectConsultationPayment({ consultation, amountCents, currency, explicitCard });

  if (collection.collectedCents <= 0) {
    await db.consultation.updateMany({
      where: { id: consultationId, billingStatus: { not: "charged" } },
      data: { billingStatus: "failed" },
    });
    notifyPaymentFailed(consultationId);
    return {
      skipped: false,
      captured: false,
      reason: consultation.stripePaymentIntentId ? "stripe_capture_failed" : "no_hold",
      error: collection.error?.message ?? null,
    };
  }

  // Record what Stripe actually collected. If the overage charge was declined the
  // customer paid only the hold — settle on that and flag the shortfall for ops.
  const chargedCents = collection.collectedCents;
  const shortfallCents = collection.shortfallCents;
  if (shortfallCents > 0) {
    log.error(
      `[billing] settleConsultation: ${consultationId} collected ${chargedCents}¢ of ${amountCents}¢ — shortfall ${shortfallCents}¢ (${collection.error?.message ?? "unknown"})`
    );
  }
  const commissionCents = computeConsultationCommissionCents(chargedCents, rate);
  const expertShareCents = chargedCents - commissionCents;

  const customerPm = await db.paymentMethod.findFirst({
    where: { customerProfileId: consultation.customerId },
    orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    select: { brand: true, last4: true },
  });
  const pmBrand = customerPm?.brand ? customerPm.brand.charAt(0).toUpperCase() + customerPm.brand.slice(1).toLowerCase() : null;
  const paymentMethodLabel = pmBrand && customerPm?.last4 ? `${pmBrand} •••• ${customerPm.last4}` : "Card";

  let result;
  try {
    result = await db.$transaction(async (tx) => {
      const transactions = [];
      for (const payment of collection.payments) {
        transactions.push(
          await tx.transaction.create({
            data: {
              type: "consultation_charge",
              amountCents: payment.amountCents,
              currency,
              status: "succeeded",
              stripePaymentIntentId: payment.paymentIntentId,
              metadata: {
                consultationId,
                customerProfileId: consultation.customerId,
                source,
                kind: payment.kind,
                brand: customerPm?.brand || null,
                last4: customerPm?.last4 || null,
                paymentMethod: paymentMethodLabel,
                method: "card",
                ...(shortfallCents > 0 ? { billedCents: amountCents, shortfallCents } : {}),
              },
            },
          })
        );
      }

      await tx.consultationCharge.create({
        data: {
          consultationId,
          transactionId: transactions[0].id,
          commissionCents,
          expertShareCents,
        },
      });

      await tx.expertEarningsLedger.create({
        data: {
          expertProfileId: consultation.expertId,
          consultationId,
          grossCents: chargedCents,
          commissionCents,
          netCents: expertShareCents,
        },
      });

      await tx.consultation.update({
        where: { id: consultationId },
        data: { billingStatus: "charged" },
      });

      return transactions[0];
    });
  } catch (err) {
    // A concurrent settlement (room_close vs retry vs manual pay) won the race.
    if (err?.code === "P2002") {
      log.info(`[billing] settleConsultation: ${consultationId} settled concurrently — skipping`);
      return { skipped: true, reason: "already_charged" };
    }
    throw err;
  }

  log.info(`[billing] settleConsultation: ${consultationId} → charged $${(chargedCents / 100).toFixed(2)} (${source})`);

  notifyPaymentSucceeded({ consultationId, amountCents: chargedCents, commissionCents, expertShareCents, currency, transactionId: result.id });

  return {
    captured: true,
    transactionId: result.id,
    amountCents: chargedCents,
    commissionCents,
    expertShareCents,
    shortfallCents,
  };
}

/** Tell the customer their consultation payment failed — non-fatal. */
function notifyPaymentFailed(consultationId) {
  (async () => {
    const consultation = await getDb().consultation.findUnique({
      where: { id: consultationId },
      include: { customer: { include: { user: true } } },
    });
    if (!consultation?.customer?.user?.id) return;
    await internalPost(NOTIFICATION_URL(), "/api/v1/notifications/dispatch", {
      userIds: [consultation.customer.user.id],
      type: "payment_failed",
      audience: "customer",
      title: "Payment Failed",
      body: "We were unable to process your consultation payment. Please check your payment method and try again.",
      data: { consultationId },
    });

    if (consultation.customer.user.email) {
      const supportEmail = await getSupportEmail();
      const emailHtml = await renderEmailTemplate({
        title: "Payment Failed",
        bodyHtml: `<p>We were unable to process your consultation payment. Please check your payment method and try again.</p><p>Still stuck? Contact us at ${supportLinkHtml(supportEmail)}.</p>`,
      });
      await sendEmail({ category: "billing",
        to: consultation.customer.user.email,
        subject: "Consultation Payment Failed",
        html: emailHtml,
      });
    }
  })().catch((err) => log.error(`[settleConsultation] Failure notification failed: ${err.message}`));
}

/**
 * Notify customer (charge confirmation) and expert (earnings credit), and email
 * a soft-copy invoice to each party — non-fatal, off the response path.
 */
function notifyPaymentSucceeded({ consultationId, amountCents, commissionCents, expertShareCents, currency, transactionId }) {
  (async () => {
    const consultation = await getDb().consultation.findUnique({
      where: { id: consultationId },
      include: {
        customer: { include: { user: true } },
        expert: { include: { user: true } },
      },
    });
    // Both parties are told, but as two dispatches rather than one. When the same
    // email holds both profiles, customer and expert are the SAME user row, so a
    // single call could not say which surface each copy belonged to — and the
    // expert's "Payment Successful" surfaced in the customer app.
    const recipients = [
      { userId: consultation?.customer?.user?.id, audience: "customer" },
      { userId: consultation?.expert?.userId, audience: "expert" },
    ].filter((r) => Boolean(r.userId));

    for (const recipient of recipients) {
      await internalPost(NOTIFICATION_URL(), "/api/v1/notifications/dispatch", {
        userIds: [recipient.userId],
        type: "payment_succeeded",
        audience: recipient.audience,
        title: "Payment Successful",
        body: `Consultation payment of $${(amountCents / 100).toFixed(2)} was processed successfully.`,
        data: { consultationId, amountCents, transactionId },
      });
    }
    await sendConsultationInvoices({ consultation, amountCents, commissionCents, expertShareCents, currency });
  })().catch((err) => log.error(`[settleConsultation] Payment notification failed: ${err.message}`));
}

export async function payConsultation(auth, consultationId, body) {
  const db = getDb();

  const consultation = await db.consultation.findFirst({
    where: { id: consultationId, customerId: auth.customerProfileId },
    include: { charge: true },
  });
  if (!consultation) throw notFound("consultationNotFound");
  if (consultation.status !== "completed") {
    throw badRequest("consultationMustBeCompletedBeforePayment", "INVALID_STATE");
  }
  if (["charged", "refunded"].includes(consultation.billingStatus) || consultation.charge) {
    throw conflict("consultationAlreadyPaid", "ALREADY_PAID");
  }
  if (computeConsultationChargeCents(consultation) <= 0) {
    throw badRequest("nothingToCharge", "INVALID_AMOUNT");
  }

  const paymentMethod = await db.paymentMethod.findFirst({
    where: { id: body.paymentMethodId, customerProfileId: auth.customerProfileId },
  });
  if (!paymentMethod) throw notFound("paymentMethodNotFound");

  const customerProfile = await db.customerProfile.findUnique({
    where: { id: auth.customerProfileId },
    select: { stripeCustomerId: true },
  });
  if (!customerProfile?.stripeCustomerId) {
    throw badRequest("noStripeCustomerFound", "NO_STRIPE_CUSTOMER");
  }

  // The hold (if still capturable) is always used first; the chosen card covers
  // the rest. `body.stripePaymentIntentId` is ignored — the hold on record is the
  // only PaymentIntent this consultation may capture.
  const result = await settleConsultation(consultationId, {
    explicitCard: {
      customerStripeId: customerProfile.stripeCustomerId,
      stripePaymentMethodId: paymentMethod.stripePaymentMethodId,
    },
    source: "customer_pay",
  });

  if (result.skipped && result.reason === "already_charged") {
    throw conflict("consultationAlreadyPaid", "ALREADY_PAID");
  }
  if (!result.captured) {
    // 402, not 5xx: the error handler hides 5xx messages, and the customer needs
    // Stripe's reason (e.g. "Your card was declined.").
    throw new AppError(result.error ?? getMessage("consultationPaymentFailed"), {
      statusCode: 402,
      code: "CAPTURE_FAILED",
    });
  }

  const transaction = await db.transaction.findUnique({ where: { id: result.transactionId } });
  return toTransactionDto(transaction);
}

/**
 * Internal service-to-service capture — called by engagement-service on room_close
 * and by the retry sweep. No customer auth required.
 */
export async function captureConsultation(consultationId, durationSeconds) {
  return settleConsultation(consultationId, { durationSeconds, source: "room_close" });
}

/**
 * Release (cancel) the pre-auth hold of a consultation that ended without a
 * billable call — declined, cancelled, never connected, or abandoned. Idempotent:
 * already-released, captured, or hold-less consultations are skipped.
 */
export async function releaseConsultationHold(consultationId) {
  const db = getDb();
  const consultation = await db.consultation.findUnique({
    where: { id: consultationId },
    include: { charge: true },
  });

  if (!consultation) return { released: false, reason: "not_found" };
  if (!consultation.stripePaymentIntentId) return { released: false, reason: "no_hold" };
  if (consultation.holdReleasedAt) return { released: false, reason: "already_released" };
  if (consultation.charge || consultation.billingStatus === "charged") {
    return { released: false, reason: "charged" };
  }
  if (!HOLD_RELEASE_STATUSES.includes(consultation.status)) {
    return { released: false, reason: "not_terminal" };
  }

  const pi = await stripeSvc.cancelPaymentIntent(consultation.stripePaymentIntentId);
  if (pi.status === "succeeded") {
    // Money was captured but no charge was recorded — never silently void that.
    log.error(
      `[billing] releaseConsultationHold: PI ${pi.id} for ${consultationId} (${consultation.status}) is captured with no charge row — needs manual review`
    );
    return { released: false, reason: "captured_without_charge" };
  }

  await db.consultation.update({
    where: { id: consultationId },
    data: { holdReleasedAt: new Date() },
  });
  log.info(`[billing] releaseConsultationHold: released ${pi.id} for ${consultationId} (${consultation.status})`);
  return { released: true, paymentIntentId: pi.id };
}

/**
 * Sweep: release holds that the per-event release missed, and expire abandoned
 * requests. A consultation still `requested`/`ringing` after `abandonMinutes`
 * was never answered — mark it failed (same as the engagement ghost cleanup)
 * so its hold is released and the expert can no longer accept it.
 */
export async function releaseStaleHolds({
  abandonMinutes = Number(process.env.HOLD_ABANDON_MINUTES || 60),
  limit = Number(process.env.HOLD_RELEASE_BATCH || 100),
} = {}) {
  const db = getDb();
  const abandonCutoff = new Date(Date.now() - abandonMinutes * 60 * 1000);

  // Never answered, or accepted but nobody ever joined the room.
  const abandoned = await db.consultation.updateMany({
    where: {
      OR: [
        { status: { in: HOLDABLE_STATUSES }, requestedAt: { lt: abandonCutoff } },
        { status: "accepted", startedAt: null, acceptedAt: { lt: abandonCutoff } },
      ],
    },
    data: { status: "failed", endedAt: new Date(), durationSeconds: 0 },
  });

  const candidates = await db.consultation.findMany({
    where: {
      status: { in: HOLD_RELEASE_STATUSES },
      stripePaymentIntentId: { not: null },
      holdReleasedAt: null,
      billingStatus: { not: "charged" },
    },
    select: { id: true },
    orderBy: { requestedAt: "asc" },
    take: limit,
  });

  let released = 0;
  let failed = 0;
  let skipped = 0;
  for (const c of candidates) {
    try {
      const result = await releaseConsultationHold(c.id);
      if (result.released) released += 1;
      else skipped += 1;
    } catch (err) {
      failed += 1;
      log.error(`[releaseStaleHolds] ${c.id} threw: ${err.message}`);
    }
  }

  log.info(
    `[releaseStaleHolds] abandoned=${abandoned.count} scanned=${candidates.length} released=${released} skipped=${skipped} failed=${failed}`
  );
  return { abandoned: abandoned.count, scanned: candidates.length, released, skipped, failed };
}

/**
 * Admin refund: return everything charged for a consultation (hold capture +
 * any overage charge) to the customer's card, and drop the expert's unpaid
 * earnings for it.
 *
 * Refused once the expert's share is part of a payout (sent, in flight, or
 * failed-but-owning): pulling money back from a Connect account is a transfer
 * reversal and needs a deliberate decision, not a button.
 *
 * Retry-safe: Stripe refunds are idempotency-keyed per PaymentIntent, and the
 * DB is only updated once every refund has been issued.
 */
export async function refundConsultation(consultationId, { reason, adminUserId } = {}) {
  const db = getDb();
  const consultation = await db.consultation.findUnique({
    where: { id: consultationId },
    include: { charge: true, earningsLedger: true, customer: { include: { user: true } } },
  });
  if (!consultation) throw notFound("consultationNotFound");
  if (consultation.billingStatus === "refunded") throw conflict("consultationAlreadyRefunded", "ALREADY_REFUNDED");
  if (!consultation.charge || consultation.billingStatus !== "charged") {
    throw badRequest("consultationNotCharged", "NOT_CHARGED");
  }
  if (consultation.earningsLedger.some((row) => row.payoutId)) {
    throw badRequest("refundBlockedEarningsPaidOut", "EARNINGS_PAID_OUT");
  }
  if (consultation.charge.disputeStatus === "open") {
    // The customer's bank already pulled the money back; Stripe refuses refunds
    // on a disputed charge. Respond to the dispute in the Stripe Dashboard.
    throw badRequest("refundBlockedDisputeOpen", "DISPUTE_OPEN");
  }

  const charges = await db.transaction.findMany({
    where: {
      type: "consultation_charge",
      status: "succeeded",
      stripePaymentIntentId: { not: null },
      OR: [
        { id: consultation.charge.transactionId },
        { metadata: { path: ["consultationId"], equals: consultationId } },
      ],
    },
  });
  if (charges.length === 0) throw badRequest("consultationNotCharged", "NOT_CHARGED");

  const issued = [];
  for (const charge of charges) {
    try {
      const refund = await stripeSvc.refundPaymentIntent({
        paymentIntentId: charge.stripePaymentIntentId,
        metadata: { consultationId, transactionId: charge.id },
      });
      issued.push({ charge, refund });
    } catch (err) {
      log.error(`[refundConsultation] refund of ${charge.stripePaymentIntentId} failed: ${err.message}`);
      throw new AppError(err.message, { statusCode: 402, code: "REFUND_FAILED" });
    }
  }

  await db.$transaction(async (tx) => {
    await tx.transaction.updateMany({
      where: { id: { in: charges.map((c) => c.id) } },
      data: { status: "refunded" },
    });
    for (const { charge, refund } of issued) {
      await tx.transaction.create({
        data: {
          type: "refund",
          amountCents: refund.amount,
          currency: charge.currency,
          status: refund.status === "succeeded" ? "succeeded" : "pending",
          metadata: {
            consultationId,
            customerProfileId: consultation.customerId,
            refundedTransactionId: charge.id,
            stripeRefundId: refund.id,
            reason: reason ?? null,
            adminUserId: adminUserId ?? null,
            brand: charge.metadata?.brand || null,
            last4: charge.metadata?.last4 || null,
            paymentMethod: charge.metadata?.paymentMethod || (charge.metadata?.brand && charge.metadata?.last4 ? `${charge.metadata.brand} •••• ${charge.metadata.last4}` : "Original Payment Method"),
          },
        },
      });
    }
    // The expert earns nothing for a refunded call. Only unpaid rows exist here
    // (checked above); the payoutId guard keeps a concurrent payout claim safe.
    await tx.expertEarningsLedger.deleteMany({ where: { consultationId, payoutId: null } });
    await tx.consultation.update({ where: { id: consultationId }, data: { billingStatus: "refunded" } });
  });

  const refundedCents = issued.reduce((sum, { refund }) => sum + refund.amount, 0);
  log.info(`[refundConsultation] admin ${adminUserId ?? "-"} refunded ${refundedCents}¢ for ${consultationId}`);

  const customerUserId = consultation.customer?.user?.id;
  if (customerUserId) {
    internalPost(NOTIFICATION_URL(), "/api/v1/notifications/dispatch", {
      userIds: [customerUserId],
      type: "payment_refunded",
      audience: "customer",
      title: "Refund Issued",
      body: `A refund of $${(refundedCents / 100).toFixed(2)} for your consultation is on its way to your card.`,
      data: { consultationId, amountCents: refundedCents },
    }).catch((err) => log.error(`[refundConsultation] notify failed: ${err.message}`));
  }

  return {
    consultationId,
    refundedCents,
    refunds: issued.map(({ refund }) => ({ id: refund.id, status: refund.status, amountCents: refund.amount })),
  };
}

/**
 * Emails a soft-copy invoice to both parties after a consultation is charged:
 *   - Customer → receipt showing the debit (amount charged).
 *   - Expert   → earnings statement showing the credit (net after commission).
 * No push is sent — the Payment Successful notification already covers the charge.
 *
 * Every step is best-effort and independent — one failed email must not stop
 * the other, and none of this is on the billing capture response path.
 */
async function sendConsultationInvoices({
  consultation,
  amountCents,
  commissionCents,
  expertShareCents,
  currency,
}) {
  if (!consultation) return;

  const customerEmail = consultation.customer?.user?.email;
  const expertEmail = consultation.expert?.user?.email;
  const customerName = customerDisplayName(consultation.customer?.user, consultation.customer);
  const expertName = expertDisplayName(consultation.expert);

  const recipients = [
    {
      audience: "customer",
      email: customerEmail,
    },
    {
      audience: "expert",
      email: expertEmail,
    },
  ];

  for (const recipient of recipients) {
    if (!recipient.email) {
      log.warn(
        `[captureConsultation] No email for ${recipient.audience} on consultation ${consultation.id} — skipping invoice`
      );
      continue;
    }
    try {
      const { subject, html } = await buildConsultationInvoiceEmail({
        audience: recipient.audience,
        consultation,
        amountCents,
        commissionCents,
        expertShareCents,
        currency,
        expertName,
        customerName,
      });
      await sendEmail({ category: "billing", to: recipient.email, subject, html });
      log.info(
        `[captureConsultation] Invoice emailed to ${recipient.audience} (${recipient.email}) for consultation ${consultation.id}`
      );

      // No "Invoice Available" push — the Payment Successful notification already
      // covers the charge, and the receipt is delivered by email above.
    } catch (err) {
      log.error(
        `[captureConsultation] Failed to send invoice to ${recipient.audience} (${recipient.email}): ${err.message}`
      );
    }
  }
}

// ── Expert payout onboarding (Stripe-hosted) ────────────────────────────────

/**
 * Cache the expert's payout readiness so profile reads (`payoutsActive`) need
 * no Stripe call. Keyed on the Stripe account id — callers such as the payout
 * readiness check only have that.
 */
async function cachePayoutReadiness(stripeAccountId, transfersActive) {
  await getDb().expertProfile.updateMany({
    where: { stripeAccountId },
    data: { stripeTransfersActive: Boolean(transfersActive), stripeStatusCheckedAt: new Date() },
  });
}

/**
 * One-time URL to Stripe's hosted onboarding form. Creates the expert's
 * connected account (Accounts v2 recipient) on first use; an expert who already
 * has an account — including a legacy Custom one — is sent to finish that same
 * account, never given a second one. Links expire within minutes, so the app
 * requests a fresh one on every tap.
 *
 * @param {string} returnBaseUrl public origin serving /api/v1/billing/connect/*
 */
export async function getConnectOnboardingLink(auth, { returnBaseUrl }) {
  const db = getDb();
  const expert = await db.expertProfile.findUnique({
    where: { id: auth.expertProfileId },
    include: { user: { select: { email: true } } },
  });
  if (!expert) throw notFound("expertProfileNotFound");

  let stripeAccountId = expert.stripeAccountId;
  let legacyCustom = false;

  if (!stripeAccountId) {
    // Idempotency-keyed on the expert, so a double tap returns the same account.
    const account = await stripeSvc.createRecipientAccount({
      email: expert.user?.email,
      displayName: expertDisplayName(expert),
      expertProfileId: expert.id,
    });
    await db.expertProfile.updateMany({
      where: { id: expert.id, stripeAccountId: null },
      data: { stripeAccountId: account.id, stripeTransfersActive: false },
    });
    const saved = await db.expertProfile.findUnique({
      where: { id: expert.id },
      select: { stripeAccountId: true },
    });
    stripeAccountId = saved.stripeAccountId;
    log.info(`[connect] created recipient account ${stripeAccountId} for expert ${expert.id}`);
  } else {
    ({ legacyCustom } = await stripeSvc.getConnectAccountStatus(stripeAccountId));
  }

  const base = returnBaseUrl.replace(/\/+$/, "");
  return stripeSvc.createOnboardingLink({
    stripeAccountId,
    legacyCustom,
    returnUrl: `${base}/api/v1/billing/connect/return`,
    refreshUrl: `${base}/api/v1/billing/connect/refresh`,
  });
}

/**
 * Where the expert stands with Stripe, read live (the app calls this when it
 * returns from the onboarding browser). Also refreshes the cached flag.
 *
 * onboardingStatus:
 *   not_started      — no Stripe account yet
 *   action_required  — Stripe needs more information (send them to onboarding)
 *   under_review     — nothing to provide; Stripe is verifying
 *   active           — can receive payouts
 */
export async function getConnectStatus(auth) {
  const db = getDb();
  const expert = await db.expertProfile.findUnique({
    where: { id: auth.expertProfileId },
    select: { id: true, stripeAccountId: true },
  });
  if (!expert) throw notFound("expertProfileNotFound");

  if (!expert.stripeAccountId) {
    return {
      hasAccount: false,
      onboardingStatus: "not_started",
      payoutsActive: false,
      requirementsDue: [],
      bankLast4: null,
      bankName: null,
      canOpenDashboard: false,
    };
  }

  const status = await stripeSvc.getConnectAccountStatus(expert.stripeAccountId);
  await cachePayoutReadiness(expert.stripeAccountId, status.transfersActive);

  const onboardingStatus = status.transfersActive
    ? "active"
    : status.requirementsDue.length > 0
      ? "action_required"
      : "under_review";

  return {
    hasAccount: true,
    onboardingStatus,
    payoutsActive: status.transfersActive,
    requirementsDue: status.requirementsDue,
    bankLast4: status.bankLast4,
    bankName: status.bankName,
    // The Express Dashboard exists only for Stripe-collected accounts.
    canOpenDashboard: !status.legacyCustom && status.transfersActive,
  };
}

/** One-time login URL to the expert's Stripe Express Dashboard. */
export async function getConnectDashboardLink(auth) {
  const db = getDb();
  const expert = await db.expertProfile.findUnique({
    where: { id: auth.expertProfileId },
    select: { stripeAccountId: true },
  });
  if (!expert?.stripeAccountId) throw badRequest("expertPayoutAccountMissing", "NO_CONNECT_ACCOUNT");
  const status = await stripeSvc.getConnectAccountStatus(expert.stripeAccountId);
  if (status.legacyCustom || !status.transfersActive) {
    throw badRequest("connectDashboardUnavailable", "DASHBOARD_UNAVAILABLE");
  }
  return stripeSvc.createDashboardLoginLink(expert.stripeAccountId);
}

/**
 * The legacy in-app KYC / bank forms only work for legacy Custom accounts,
 * where the platform collects requirements. Accounts created by hosted
 * onboarding are Stripe-collected, so tell an old app build to update.
 */
async function assertLegacyFormsAllowed(stripeAccountId) {
  if (!stripeAccountId) return;
  const { legacyCustom } = await stripeSvc.getConnectAccountStatus(stripeAccountId);
  if (!legacyCustom) throw conflict("connectUseHostedOnboarding", "UPDATE_APP_FOR_PAYOUT_SETUP");
}

export async function submitCustomConnectKyc(auth, body) {
  const db = getDb();
  const expert = await db.expertProfile.findUnique({
    where: { id: auth.expertProfileId },
    include: { user: true },
  });

  if (!expert) throw notFound("expertProfileNotFound");
  await assertLegacyFormsAllowed(expert.stripeAccountId);

  const userPhone = expert.user.phone?.startsWith("+") ? expert.user.phone : undefined;
  const details = {
    expertEmail: expert.user.email,
    phone: body.phone ?? userPhone,
    firstName: body.firstName,
    lastName: body.lastName,
    dob: body.dob,
    address: body.address,
    ssnLast4: body.ssnLast4,
    idNumber: body.idNumber,
    frontDocumentFileId: body.frontDocumentFileId,
    backDocumentFileId: body.backDocumentFileId,
    userIpAddress: body.userIpAddress,
  };

  // Re-submission updates the existing account (keeps its bank account);
  // only a first submission creates one.
  const account = expert.stripeAccountId
    ? await stripeSvc.updateCustomConnectAccount(expert.stripeAccountId, details)
    : await stripeSvc.createCustomConnectAccount(details);

  if (!expert.stripeAccountId) {
    // Persist the Stripe Connect account ID so attachBankAccount can reference it
    await db.expertProfile.update({
      where: { id: auth.expertProfileId },
      data: { stripeAccountId: account.id },
    });
  }

  return {
    expertProfileId: auth.expertProfileId,
    stripeAccountId: account.id,
    kycStatus: "submitted",
    transfersActive: account.capabilities?.transfers === "active",
    requirementsDue: account.requirements?.currently_due ?? [],
  };
}

export async function attachBankAccount(auth, body) {
  const db = getDb();
  const expert = await db.expertProfile.findUnique({
    where: { id: auth.expertProfileId },
  });

  if (!expert) throw notFound("expertProfileNotFound");

  // Expert must have completed KYC (Stripe Custom Connect account) before adding a bank account
  if (!expert.stripeAccountId) {
    throw badRequest("kycRequiredBeforeBankAccount", "KYC_REQUIRED");
  }
  await assertLegacyFormsAllowed(expert.stripeAccountId);

  const externalAccount = await stripeSvc.attachExternalBankAccount({
    stripeAccountId: expert.stripeAccountId,
    routingNumber: body.routingNumber,
    accountNumber: body.accountNumber,
    accountHolderName: body.accountHolderName,
  });

  return {
    expertProfileId: auth.expertProfileId,
    bankAccountId: externalAccount.id,
    status: "active",
  };
}

// ── Chargebacks and refunds made outside the admin portal ────────────────────
// Policy: when a dispute is LOST the platform absorbs it — the expert's unpaid
// earning for that call is cancelled and nothing is clawed back from them.

const usd = (cents) => `$${((cents ?? 0) / 100).toFixed(2)}`;

/**
 * Email the platform support address (Settings → Support email) about a money
 * event that needs a human. Best-effort: never blocks the webhook.
 */
function alertAdmins(subject, lines) {
  (async () => {
    const row = await getDb().platformSetting.findUnique({ where: { key: "supportEmail" } });
    const to = typeof row?.value === "string" && row.value.includes("@") ? row.value : "support@xprtlink.com";
    const html = await renderEmailTemplate({
      title: subject,
      bodyHtml: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(""),
    });
    await sendEmail({ category: "billing", to, subject, html });
  })().catch((err) => log.error(`[billing-alert] "${subject}" email failed: ${err.message}`));
}

/** The consultation a Stripe PaymentIntent was charged for, via our transaction row. */
async function findChargeContext(paymentIntentId) {
  if (!paymentIntentId) return null;
  const db = getDb();
  const txn = await db.transaction.findUnique({ where: { stripePaymentIntentId: paymentIntentId } });
  const consultationId = txn?.metadata?.consultationId;
  if (!txn || !consultationId) return null;
  const [charge, ledgerRows] = await Promise.all([
    db.consultationCharge.findUnique({ where: { consultationId } }),
    db.expertEarningsLedger.findMany({ where: { consultationId }, select: { payoutId: true } }),
  ]);
  // An earning can be split by a custom-amount payout; any paid part counts.
  const anyPaidOut = ledgerRows.some((r) => r.payoutId);
  return { txn, consultationId, charge, anyPaidOut };
}

/**
 * charge.dispute.created — the customer's bank has already taken the money
 * back (plus Stripe's dispute fee). Hold the expert's unpaid earning so the
 * payout run skips it, and alert admins: evidence must be submitted in the
 * Stripe Dashboard before the deadline.
 */
async function handleDisputeCreated(dispute) {
  const ctx = await findChargeContext(stripeId(dispute.payment_intent));
  const dueBy = dispute.evidence_details?.due_by
    ? new Date(dispute.evidence_details.due_by * 1000).toISOString().slice(0, 10)
    : "see Stripe Dashboard";

  if (!ctx?.charge) {
    log.warn(`[billing-webhook] dispute ${dispute.id} on unknown payment ${stripeId(dispute.payment_intent)}`);
    alertAdmins(getMessage("disputeAlertSubject"), [
      `A card dispute (${dispute.id}) of ${usd(dispute.amount)} was opened on a payment XprtLink has no consultation for.`,
      `Reason: ${dispute.reason}. Respond in the Stripe Dashboard by ${dueBy}.`,
    ]);
    return;
  }

  const alreadyPaidOut = ctx.anyPaidOut;
  await getDb().$transaction(async (tx) => {
    await tx.consultationCharge.update({
      where: { consultationId: ctx.consultationId },
      data: {
        disputeStatus: "open",
        stripeDisputeId: dispute.id,
        disputedAt: new Date(),
        ...(alreadyPaidOut
          ? { needsReview: true, reviewNote: "Card dispute opened after the expert was already paid for this call." }
          : {}),
      },
    });
    await tx.expertEarningsLedger.updateMany({
      where: { consultationId: ctx.consultationId, payoutId: null },
      data: { holdReason: "dispute" },
    });
  });

  log.warn(`[billing-webhook] dispute ${dispute.id} opened on consultation ${ctx.consultationId} (${usd(dispute.amount)}, ${dispute.reason})`);
  alertAdmins(getMessage("disputeAlertSubject"), [
    `A customer disputed a consultation charge of ${usd(dispute.amount)} (reason: ${dispute.reason}).`,
    `Consultation: ${ctx.consultationId}. Stripe dispute: ${dispute.id}.`,
    alreadyPaidOut
      ? "The expert had already been paid for this call — review it in the admin portal."
      : "The expert's earning for this call is on hold and won't be paid out until the dispute closes.",
    `Submit evidence in the Stripe Dashboard before ${dueBy}.`,
  ]);
}

/**
 * charge.dispute.closed — won: release the hold, the expert is paid in the
 * next run. Lost: the platform absorbs it; the held earning is cancelled.
 */
async function handleDisputeClosed(dispute) {
  const ctx = await findChargeContext(stripeId(dispute.payment_intent));
  if (!ctx?.charge) {
    log.warn(`[billing-webhook] dispute ${dispute.id} closed (${dispute.status}) on unknown payment`);
    return;
  }

  const lost = dispute.status === "lost";
  const alreadyPaidOut = ctx.anyPaidOut;
  await getDb().$transaction(async (tx) => {
    await tx.consultationCharge.update({
      where: { consultationId: ctx.consultationId },
      data: {
        disputeStatus: lost ? "lost" : "won",
        ...(lost && alreadyPaidOut
          ? { needsReview: true, reviewNote: "Dispute lost after the expert was paid; the platform absorbed the loss." }
          : {}),
      },
    });
    if (lost) {
      await tx.expertEarningsLedger.deleteMany({ where: { consultationId: ctx.consultationId, payoutId: null } });
    } else {
      await tx.expertEarningsLedger.updateMany({
        where: { consultationId: ctx.consultationId, holdReason: "dispute" },
        data: { holdReason: null },
      });
    }
  });

  log.info(`[billing-webhook] dispute ${dispute.id} closed: ${dispute.status} (consultation ${ctx.consultationId})`);
  alertAdmins(getMessage(lost ? "disputeLostAlertSubject" : "disputeWonAlertSubject"), [
    `The card dispute ${dispute.id} on consultation ${ctx.consultationId} closed as "${dispute.status}".`,
    lost
      ? `The platform keeps the loss of ${usd(dispute.amount)}; the expert's unpaid earning for this call was canceled.`
      : "The funds were returned and the expert's earning is released for the next payout.",
  ]);
}

/**
 * charge.refunded — only acts on refunds made OUTSIDE the admin portal (the
 * portal tags its refunds source=xprtlink_admin and records them itself).
 * Full refund of every charge of the call → same outcome as a portal refund.
 * Partial refund → recorded and flagged for an admin; the expert's earning is
 * left alone (how much they lose is a policy call).
 */
async function handleChargeRefunded(stripeCharge) {
  const ctx = await findChargeContext(stripeId(stripeCharge.payment_intent));
  if (!ctx) {
    log.info(`[billing-webhook] charge.refunded for ${stripeCharge.id} — no consultation, ignoring`);
    return;
  }

  const refunds = await stripeSvc.listRefundsForCharge(stripeCharge.id);
  const external = refunds.filter(
    (r) => r.metadata?.source !== "xprtlink_admin" && ["succeeded", "pending"].includes(r.status)
  );
  if (external.length === 0) return; // portal refund — already recorded

  const db = getDb();
  const recorded = await db.transaction.findMany({
    where: { type: "refund", metadata: { path: ["consultationId"], equals: ctx.consultationId } },
    select: { metadata: true },
  });
  const recordedIds = new Set(recorded.map((t) => t.metadata?.stripeRefundId).filter(Boolean));
  const fresh = external.filter((r) => !recordedIds.has(r.id));
  if (fresh.length === 0) return;

  const fullyRefunded = stripeCharge.refunded === true;
  const outcome = await db.$transaction(async (tx) => {
    for (const r of fresh) {
      await tx.transaction.create({
        data: {
          type: "refund",
          amountCents: r.amount,
          currency: ctx.txn.currency,
          status: r.status === "succeeded" ? "succeeded" : "pending",
          metadata: {
            consultationId: ctx.consultationId,
            customerProfileId: ctx.txn.metadata?.customerProfileId ?? null,
            refundedTransactionId: ctx.txn.id,
            stripeRefundId: r.id,
            source: "stripe_dashboard",
            brand: ctx.txn.metadata?.brand || null,
            last4: ctx.txn.metadata?.last4 || null,
            paymentMethod: ctx.txn.metadata?.paymentMethod || (ctx.txn.metadata?.brand && ctx.txn.metadata?.last4 ? `${ctx.txn.metadata.brand} •••• ${ctx.txn.metadata.last4}` : "Original Payment Method"),
          },
        },
      });
    }
    if (fullyRefunded) {
      await tx.transaction.update({ where: { id: ctx.txn.id }, data: { status: "refunded" } });
    }

    // Every charge of the call refunded (hold capture + any overage)?
    const charges = await tx.transaction.findMany({
      where: {
        type: "consultation_charge",
        OR: [
          ...(ctx.charge ? [{ id: ctx.charge.transactionId }] : []),
          { metadata: { path: ["consultationId"], equals: ctx.consultationId } },
        ],
      },
      select: { status: true },
    });
    const allRefunded = charges.length > 0 && charges.every((c) => c.status === "refunded");
    const alreadyPaidOut = ctx.anyPaidOut;

    if (allRefunded) {
      await tx.expertEarningsLedger.deleteMany({ where: { consultationId: ctx.consultationId, payoutId: null } });
      await tx.consultation.update({ where: { id: ctx.consultationId }, data: { billingStatus: "refunded" } });
    }
    const note = allRefunded
      ? alreadyPaidOut
        ? "Refunded in the Stripe Dashboard after the expert was already paid for this call."
        : null
      : `Partial refund of ${usd(fresh.reduce((sum, r) => sum + r.amount, 0))} made in the Stripe Dashboard; the expert's earning was not changed.`;
    if (note && ctx.charge) {
      await tx.consultationCharge.update({
        where: { consultationId: ctx.consultationId },
        data: { needsReview: true, reviewNote: note },
      });
    }
    return { allRefunded, note };
  });

  log.info(
    `[billing-webhook] Stripe Dashboard refund on consultation ${ctx.consultationId}: ${fresh.length} refund(s), fullyRefunded=${outcome.allRefunded}`
  );
  if (outcome.note) {
    alertAdmins(getMessage("refundReviewAlertSubject"), [
      `A refund was made directly in the Stripe Dashboard for consultation ${ctx.consultationId}.`,
      outcome.note,
      "Review it under Payments in the admin portal.",
    ]);
  }
}

/**
 * Billing period of a Stripe subscription as Dates, or null when Stripe sent none.
 * Older API versions carry it on the subscription; 2025-03-31+ moved it to the first
 * item, and webhook payloads follow the endpoint's API version, not the SDK pin.
 */
// Price -> Product lookups are stable, so remember them for the life of the process.
const priceProductCache = new Map();
async function stripeProductOfPrice(priceId) {
  if (!priceId) return null;
  if (priceProductCache.has(priceId)) return priceProductCache.get(priceId);
  try {
    const productId = await stripeSvc.getPriceProductId(priceId);
    if (productId) priceProductCache.set(priceId, productId);
    return productId ?? null;
  } catch (err) {
    log.warn({ priceId, err: err.message }, "[billing-webhook] could not resolve the Stripe product of a price");
    return null;
  }
}

/**
 * The plan a Stripe Price belongs to. First by the plan's current Price; failing that by Stripe Product, so an
 * older Price of the same product (e.g. before an admin changed the website price, which subscribers keep) still
 * maps to the right plan when the expert switches plans in the Customer Portal.
 */
async function planForStripePrice(db, priceId) {
  if (!priceId) return null;
  const exact = await db.subscriptionPlan.findFirst({ where: { stripePriceId: priceId } });
  if (exact) return exact;
  const productId = await stripeProductOfPrice(priceId);
  if (!productId) return null;
  const plans = (await db.subscriptionPlan.findMany?.({ where: { stripePriceId: { not: null } } })) ?? [];
  for (const plan of plans) {
    if ((await stripeProductOfPrice(plan.stripePriceId)) === productId) return plan;
  }
  return null;
}

function stripePeriod(sub) {
  const item = sub?.items?.data?.[0];
  const start = sub?.current_period_start ?? item?.current_period_start;
  const end = sub?.current_period_end ?? item?.current_period_end;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start: new Date(start * 1000), end: new Date(end * 1000) };
}

export async function handleStripeWebhook(payload, signature) {
  const event = stripeSvc.constructWebhookEvent(payload, signature);
  const db = getDb();

  // Webhook event deduplication — prevent processing the same event twice on retries
  const alreadyProcessed = await db.processedWebhookEvent.findUnique({
    where: { id: event.id },
  });
  if (alreadyProcessed) {
    log.info(`[billing-webhook] Skipping duplicate event: ${event.id} (${event.type})`);
    return { received: true, eventType: event.type, duplicate: true };
  }

  switch (event.type) {
    case "payment_intent.succeeded": {
      // Capture confirmed by Stripe — sync the transaction row only. The
      // consultation is flipped to `charged` by settleConsultation together with
      // its charge + ledger rows; flipping it here without them would hide a
      // capture whose DB write failed from the retry sweep, and the expert would
      // never be credited.
      const pi = event.data.object;
      await db.transaction.updateMany({
        where: { stripePaymentIntentId: pi.id, status: { not: "refunded" } },
        data: { status: "succeeded" },
      });
      log.info(`[billing-webhook] payment_intent.succeeded PI=${pi.id}`);
      break;
    }

    case "payment_intent.payment_failed": {
      // Hold, overage, or direct charge declined. Never downgrade a consultation
      // that has already been settled (e.g. a declined overage after a capture).
      const pi = event.data.object;
      await db.transaction.updateMany({
        where: { stripePaymentIntentId: pi.id },
        data: { status: "failed" },
      });
      const consultationId = pi.metadata?.consultationId;
      if (consultationId) {
        await db.consultation.updateMany({
          where: { id: consultationId, billingStatus: "pending" },
          data: { billingStatus: "failed" },
        });
      }
      log.info(`[billing-webhook] payment_intent.payment_failed PI=${pi.id}`);
      break;
    }

    case "payment_intent.canceled": {
      // Hold released — by us, or expired by Stripe after ~7 days uncaptured.
      const pi = event.data.object;
      await db.consultation.updateMany({
        where: { stripePaymentIntentId: pi.id, holdReleasedAt: null },
        data: { holdReleasedAt: new Date() },
      });
      log.info(`[billing-webhook] payment_intent.canceled PI=${pi.id} reason=${pi.cancellation_reason ?? "-"}`);
      break;
    }

    case "account.updated": {
      // Expert Connect status. Payout readiness is checked live against Stripe
      // before every transfer; this log gives ops the history.
      const account = event.data.object;
      await cachePayoutReadiness(account.id, account.capabilities?.transfers === "active");
      log.info(
        `[billing-webhook] account.updated ${account.id} transfers=${account.capabilities?.transfers ?? "-"} payouts_enabled=${account.payouts_enabled} due=${JSON.stringify(account.requirements?.currently_due ?? [])}`
      );
      break;
    }

    case "transfer.created": {
      // Payout transfer created on Stripe. runPayouts already sets the payout to
      // `paid` and stamps stripeTransferId optimistically; this reconciles the id
      // in case it was missing (e.g. the DB update after transfers.create failed).
      const transfer = event.data.object;
      // Match on the stored transfer id, or — when the DB write after the
      // transfer failed and no id was stored — on transfer_group PAYOUT_<id>.
      const payoutId = transfer.transfer_group?.startsWith("PAYOUT_")
        ? transfer.transfer_group.slice("PAYOUT_".length)
        : null;
      const updated = await db.expertPayout.updateMany({
        where: {
          status: { not: "paid" },
          OR: [
            { stripeTransferId: transfer.id },
            ...(payoutId ? [{ id: payoutId, stripeTransferId: null }] : []),
          ],
        },
        data: { status: "paid", stripeTransferId: transfer.id },
      });
      if (updated.count > 0) {
        log.info(`[billing-webhook] transfer.created reconciled payout for transfer=${transfer.id}`);
      }
      break;
    }

    case "transfer.reversed": {
      // A previously-created transfer was reversed (claw-back / destination could
      // not receive). The money has returned to the platform balance, so the payout
      // is no longer paid: mark it failed AND return its earnings to the unpaid pool
      // (unstamp payoutId) so the next runPayouts re-pays the expert. Keyed on the
      // Stripe transfer id.
      const transfer = event.data.object;
      const payout = await db.expertPayout.findFirst({
        where: { stripeTransferId: transfer.id },
      });
      if (!payout) {
        log.warn(`[billing-webhook] transfer.reversed for unknown transfer=${transfer.id} — no matching payout`);
        break;
      }
      if (payout.status === "failed") {
        log.info(`[billing-webhook] transfer.reversed payout=${payout.id} already failed — skipping`);
        break;
      }
      await db.$transaction(async (tx) => {
        await tx.expertPayout.update({
          where: { id: payout.id },
          data: { status: "failed" },
        });
        // Return the settled earnings to the unpaid pool for the next run.
        await tx.expertEarningsLedger.updateMany({
          where: { payoutId: payout.id },
          data: { payoutId: null },
        });
      });
      log.warn(`[billing-webhook] transfer.reversed payout=${payout.id} transfer=${transfer.id} — earnings returned to unpaid pool`);
      break;
    }

    case "charge.dispute.created":
      await handleDisputeCreated(event.data.object);
      break;

    case "charge.dispute.closed":
      await handleDisputeClosed(event.data.object);
      break;

    case "charge.refunded":
      await handleChargeRefunded(event.data.object);
      break;

    case "payout.failed": {
      // A Connect account's own bank payout (Stripe → expert's bank) failed. This is
      // downstream of our transfer (funds already left the platform balance) and
      // Stripe retries it, so we do not unstamp earnings here — we only record it for
      // operator visibility. No payout row is keyed to this object; log and move on.
      const payout = event.data.object;
      log.error(`[billing-webhook] payout.failed stripePayoutId=${payout.id} amount=${payout.amount} — expert bank payout failed on Stripe`);
      break;
    }

    case "checkout.session.completed": {
      const session = event.data.object;
      // A free-trial checkout completes with "no_payment_required" (nothing charged yet).
      if (session.mode !== "subscription" || !["paid", "no_payment_required"].includes(session.payment_status)) break;
      const { expertProfileId, planId } = session.metadata ?? {};
      if (!expertProfileId || !planId) {
        log.warn(`[billing-webhook] checkout.session.completed missing metadata session=${session.id}`);
        break;
      }
      const stripeSubscriptionId =
        typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
      if (!stripeSubscriptionId) {
        log.warn(`[billing-webhook] checkout.session.completed no subscription id session=${session.id}`);
        break;
      }

      // Retrieve the subscription from Stripe to get the actual period dates
      const sdk = stripeSvc._requireStripeForWebhook();
      const stripeSub = await sdk.subscriptions.retrieve(stripeSubscriptionId);
      const period = stripePeriod(stripeSub);
      if (!period) throw new Error(`Stripe subscription ${stripeSubscriptionId} has no billing period`);
      const periodStart = period.start;
      const periodEnd = period.end;
      const trialEndsAt = stripeSub.status === "trialing" && stripeSub.trial_end ? new Date(stripeSub.trial_end * 1000) : null;

      // A second checkout opened in another tab/URL can also complete. Cancel the
      // older Stripe subscription itself, otherwise the expert is billed for both.
      const duplicateStripeSubs = await db.expertSubscription.findMany({
        where: {
          expertProfileId,
          status: "active",
          store: "stripe",
          externalSubscriptionId: { not: stripeSubscriptionId },
        },
        select: { externalSubscriptionId: true },
      });
      for (const dup of duplicateStripeSubs) {
        try {
          await sdk.subscriptions.cancel(dup.externalSubscriptionId);
          log.warn(`[billing-webhook] canceled duplicate Stripe subscription ${dup.externalSubscriptionId} for expert ${expertProfileId}`);
        } catch (err) {
          log.error(`[billing-webhook] failed to cancel duplicate Stripe subscription ${dup.externalSubscriptionId}: ${err.message}`);
        }
      }

      await db.$transaction(async (tx) => {
        // Cancel any other active subscriptions for this expert
        await tx.expertSubscription.updateMany({
          where: { expertProfileId, status: "active" },
          data: { status: "canceled", canceledAt: new Date(), cancelAtPeriodEnd: false },
        });

        await tx.expertSubscription.upsert({
          where: { store_externalSubscriptionId: { store: "stripe", externalSubscriptionId: stripeSubscriptionId } },
          update: {
            expertProfileId,
            planId,
            status: "active",
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
            cancelAtPeriodEnd: false,
            canceledAt: null,
            trialEndsAt,
          },
          create: {
            expertProfileId,
            planId,
            store: "stripe",
            externalSubscriptionId: stripeSubscriptionId,
            status: "active",
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
            trialEndsAt,
          },
        });

        // Flip search eligibility when verification is approved
        await tx.expertProfile.updateMany({
          where: { id: expertProfileId, verificationStatus: "approved", searchEligible: false },
          data: { searchEligible: true, availabilityStatus: "online" },
        });
      });

      // Best-effort notification
      const expertUser = await db.expertProfile.findUnique({
        where: { id: expertProfileId },
        select: { userId: true },
      });
      if (expertUser) {
        internalPost(NOTIFICATION_URL(), "/api/v1/notifications/dispatch", {
          userIds: [expertUser.userId],
          type: "subscription_activated",
          audience: "expert",
          title: "Subscription Activated",
          body: "Your XprtLink expert plan is now active.",
          data: { planId },
        }).catch((err) => log.warn(`[billing-webhook] notification dispatch failed: ${err.message}`));
      }
      log.info(`[billing-webhook] checkout.session.completed expertProfileId=${expertProfileId} sub=${stripeSubscriptionId}`);
      break;
    }

    case "customer.subscription.updated": {
      const sub = event.data.object;
      const stripeSubscriptionId = sub.id;
      const row = await db.expertSubscription.findUnique({
        where: { store_externalSubscriptionId: { store: "stripe", externalSubscriptionId: stripeSubscriptionId } },
      });
      if (!row) break;

      // "trialing" is a paid-up free trial: entitled exactly like active.
      const isLive = sub.status === "active" || sub.status === "trialing";
      const newStatus = isLive ? "active" : sub.status === "canceled" ? "canceled" : "expired";
      const period = stripePeriod(sub);
      // A plan switch made in the Stripe Customer Portal arrives as a new Price on the subscription:
      // follow it. Unknown prices (e.g. an older Price an admin has since replaced) change nothing.
      const stripePriceId = sub.items?.data?.[0]?.price?.id;
      const switchedPlan = await planForStripePrice(db, stripePriceId);
      const newPlanId = switchedPlan && switchedPlan.id !== row.planId ? switchedPlan.id : null;
      await db.expertSubscription.update({
        where: { id: row.id },
        data: {
          ...(newPlanId ? { planId: newPlanId } : {}),
          status: newStatus,
          ...(period ? { currentPeriodStart: period.start, currentPeriodEnd: period.end } : {}),
          cancelAtPeriodEnd: sub.cancel_at_period_end ?? false,
          canceledAt: sub.canceled_at ? new Date(sub.canceled_at * 1000) : null,
          trialEndsAt: sub.status === "trialing" && sub.trial_end ? new Date(sub.trial_end * 1000) : null,
        },
      });

      if (newStatus === "active") {
        // Payment recovered after a failed renewal: restore the listing the lapse removed.
        await db.expertProfile.updateMany({
          where: { id: row.expertProfileId, verificationStatus: "approved", searchEligible: false },
          data: { searchEligible: true, availabilityStatus: "online" },
        });
      } else {
        const stillActive = await db.expertSubscription.findFirst({
          where: { expertProfileId: row.expertProfileId, status: "active" },
          select: { id: true },
        });
        if (!stillActive) {
          await db.expertProfile.updateMany({
            where: { id: row.expertProfileId, searchEligible: true },
            data: { searchEligible: false },
          });
        }
      }
      log.info(`[billing-webhook] customer.subscription.updated sub=${stripeSubscriptionId} status=${newStatus}${newPlanId ? ` plan→${switchedPlan.code}` : ""}`);
      break;
    }

    case "customer.subscription.deleted": {
      const sub = event.data.object;
      const row = await db.expertSubscription.findUnique({
        where: { store_externalSubscriptionId: { store: "stripe", externalSubscriptionId: sub.id } },
      });
      if (!row) break;
      await db.expertSubscription.update({
        where: { id: row.id },
        data: { status: "canceled", canceledAt: new Date(), cancelAtPeriodEnd: false },
      });
      const stillActive = await db.expertSubscription.findFirst({
        where: { expertProfileId: row.expertProfileId, status: "active" },
        select: { id: true },
      });
      if (!stillActive) {
        await db.expertProfile.updateMany({
          where: { id: row.expertProfileId, searchEligible: true },
          data: { searchEligible: false },
        });
      }
      log.info(`[billing-webhook] customer.subscription.deleted sub=${sub.id}`);
      break;
    }

    default:
      break;
  }

  // Record processed event for deduplication
  await db.processedWebhookEvent.create({
    data: { id: event.id, eventType: event.type },
  }).catch((err) => {
    // Non-fatal — if insert fails (e.g., duplicate from race), the event was still processed
    log.warn(`[billing-webhook] Failed to record processed event ${event.id}: ${err.message}`);
  });

  return { received: true, eventType: event.type };
}


export async function listTransactions(auth, query) {
  if (!auth.customerProfileId) throw forbidden("customerAccessRequired");
  const { page, limit, skip } = parsePagination(query);
  const db = getDb();

  const where = {
    OR: [
      {
        consultationCharge: {
          consultation: {
            customerId: auth.customerProfileId,
          },
        },
      },
      {
        metadata: {
          path: ["customerProfileId"],
          equals: auth.customerProfileId,
        },
      },
    ],
  };

  const [rows, total] = await Promise.all([
    db.transaction.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
      include: {
        consultationCharge: {
          include: {
            consultation: {
              include: { 
                customer: { include: { avatarMedia: true } }, 
                expert: { include: { avatarMedia: true } }
              },
            },
          },
        },
      },
    }),
    db.transaction.count({ where }),
  ]);

  const items = rows.map((t) => toTransactionDto(t));
  return paginatedResult(items, { page, limit, total });
}

export async function getTransaction(auth, transactionId) {
  const db = getDb();
  const tx = await db.transaction.findUnique({
    where: { id: transactionId },
    include: {
      consultationCharge: {
        include: {
          consultation: {
            include: { customer: true, expert: true },
          },
        },
      },
    },
  });

  if (!tx) throw notFound("transactionNotFound");

  const consultation = tx.consultationCharge?.consultation;
  if (consultation) {
    // Consultation-linked transaction: check participant ownership
    // Matched against the side the session is using: every JWT carries both
    // profile ids, so an id-only comparison let a dual-role account read the
    // other surface's transaction.
    const isCustomer =
      auth.role === "customer" && consultation.customerId === auth.customerProfileId;
    const isExpert =
      auth.role === "expert" && consultation.expertId === auth.expertProfileId;
    if (!isCustomer && !isExpert) throw forbidden("notFound");
  } else {
    // C7: Subscription / other transaction: check ownership via metadata
    // metadata is stored as { expertProfileId, customerProfileId, ... } at creation time
    const meta = tx.metadata ?? {};
    const ownerExpertId = meta.expertProfileId ?? null;
    const ownerCustomerId = meta.customerProfileId ?? null;

    const isOwner =
      (auth.role === "expert" && auth.expertProfileId && ownerExpertId === auth.expertProfileId) ||
      (auth.role === "customer" && auth.customerProfileId && ownerCustomerId === auth.customerProfileId);

    if (!isOwner) throw forbidden("notFound");
  }

  return toTransactionDto(tx);
}

/**
 * Internal-only: return the ConsultationCharge for a given consultation.
 * Called by engagement-service via the internal GET /consultations/:id/charge endpoint.
 * Returns null if no charge exists yet (pre-billing state).
 */
export async function getConsultationCharge(consultationId) {
  return getDb().consultationCharge.findUnique({
    where: { consultationId },
  });
}

/** The in-app downgrade waiting for the paid period to end, or null. Needs the row loaded with `pendingPlan`. */
function toPendingPlanChange(sub) {
  if (!sub?.pendingPlan || !sub.pendingEffectiveAt) return null;
  return { planCode: sub.pendingPlan.code, planName: sub.pendingPlan.name, effectiveAt: toIso(sub.pendingEffectiveAt) };
}

/** Active plans for the public website: display fields only, website (Stripe) price. */
export async function listPublicPlans() {
  const plans = await getDb().subscriptionPlan.findMany({
    where: { isActive: true },
    orderBy: { priceMonthlyCents: "asc" },
  });
  return plans.map((plan) => {
    const { code, name, tagline, webPriceMonthly, webTrialDays, currency, isMostPopular, keyFeatures } = toSubscriptionPlanDto(plan);
    return { code, name, tagline, webPriceMonthly, webTrialDays, currency, isMostPopular, keyFeatures };
  });
}

export async function listSubscriptionPlans(auth, { supportsDowngrade = false } = {}) {
  const db = getDb();
  const plans = await db.subscriptionPlan.findMany({
    where: { isActive: true },
    orderBy: { priceMonthlyCents: "asc" },
  });

  let activeSub = null;
  if (auth?.expertProfileId) {
    activeSub = await db.expertSubscription.findFirst({
      where: {
        expertProfileId: auth.expertProfileId,
        status: { in: ["active", "grace_period", "on_hold"] },
        currentPeriodEnd: { gt: new Date() },
      },
      include: { plan: true, pendingPlan: true },
      orderBy: { createdAt: "desc" },
    });
  }

  // Determine top-level eligibility once so every plan can reference it
  const hasActiveEntitlement = Boolean(activeSub);
  const activeSubPlanCode = activeSub?.plan?.code ?? null;
  const activeStore = activeSub?.store ?? null;
  const activePlanId = activeSub?.planId ?? null;
  // In-app downgrades wait for the paid period to end; only builds that send the capability header get them.
  const canDowngrade = supportsDowngrade && IN_APP_STORES.includes(activeStore);
  const pendingPlanId = activeSub?.pendingPlanId ?? null;
  const pendingPlanChange = toPendingPlanChange(activeSub);
  const actionFor = (plan) => {
    const change = activeSub ? comparePlans(activeSubPlanCode, plan.code) : PLAN_CHANGE.NEW;
    if (change === PLAN_CHANGE.SAME) return canDowngrade && pendingPlanId ? "keep_current" : "current";
    if (change === PLAN_CHANGE.DOWNGRADE) {
      if (!canDowngrade) return "downgrade_blocked";
      return plan.id === pendingPlanId ? "scheduled" : "downgrade";
    }
    return change === PLAN_CHANGE.UPGRADE ? "upgrade" : "purchase";
  };
  const BUYABLE = ["upgrade", "purchase", "downgrade", "keep_current"];
  const anyPlanPurchasable = plans.some((p) => BUYABLE.includes(actionFor(p)));

  return plans.map((plan) => {
    const dto = toSubscriptionPlanDto(plan);
    const isCurrent = Boolean(activeSub && activeSub.planId === plan.id);
    dto.isCurrentPlan = isCurrent;
    dto.isSubscribed = isCurrent;
    dto.gateway = isCurrent ? activeSub.store : null;
    dto.store = isCurrent ? activeSub.store : null;
    dto.subscribedVia = isCurrent ? activeSub.store : null;

    // Eligibility signal — Flutter uses this to disable/hide purchase buttons
    // and display the correct locked-state alert before the user even taps.
    dto.planChangeAction = actionFor(plan);
    dto.planPurchaseEligible = BUYABLE.includes(dto.planChangeAction);
    dto.pendingPlanChange = pendingPlanChange;
    // Screen-level flag (identical on every plan): true when anything can still be bought.
    dto.purchaseEligible = !hasActiveEntitlement || anyPlanPurchasable;
    dto.activeSubscriptionStore = activeStore;   // null when no active subscription
    dto.activePlanId = activePlanId;             // null when no active subscription
    // Website (Stripe) subscribers: the app must show no purchase / upgrade / restore, only "manage on the website".
    const managedOnWeb = activeStore === "stripe";
    dto.managedOnWeb = managedOnWeb;
    dto.restoreEligible = !managedOnWeb;
    dto.managementUrl = managedOnWeb ? getWebManagementUrl() : null;
    if (managedOnWeb) {
      dto.planChangeAction = isCurrent ? "current" : "manage_on_web";
      dto.planPurchaseEligible = false;
      dto.purchaseEligible = false;
    }
    return dto;
  });
}

/**
 * Pre-purchase eligibility check — called by Flutter before showing the purchase
 * sheet or initiating an IAP. Returns a structured response so the UI can show the
 * correct locked-state alert for each of the three cross-platform cases:
 *
 *   Case 1 & 2  eligible=false, reason="ACTIVE_SUBSCRIPTION", activeStore tells UI which URL to open
 *   Case 3      handled at verify time (conflict throws SUBSCRIPTION_ALREADY_LINKED)
 *   Eligible    eligible=true — safe to initiate a new IAP
 *
 * NOTE: This is informational only. The IAP verify endpoints enforce eligibility
 * authoritatively on the server side regardless of what this endpoint returns.
 */
export async function checkPurchaseEligibility(auth, input = {}) {
  const db = getDb();
  const now = new Date();
  const { planCode = null, store = null, purchaseToken = null, originalTransactionId = null, supportsDowngrade = false } = input;

  // 1. Ownership: does the store purchase the device holds belong to someone else?
  //    Server-side lookup only — never trusts local/cached state or device IDs.
  const externalId = store === "google" ? purchaseToken : store === "apple" ? originalTransactionId : null;
  if (externalId) {
    const owner = await findForeignOwner(db, { store, externalSubscriptionId: externalId, expertProfileId: auth.expertProfileId });
    const ownerState = owner ? await ownerHasLiveEntitlement(owner, now) : null;
    if (ownerState === "unknown") {
      // Store unreachable: say so and let the client retry, rather than telling the
      // user their purchase belongs to someone else when we never confirmed that.
      logSubscriptionEvent("BLOCKED", { store, plan: planCode, expertProfileId: auth.expertProfileId, note: `Before purchase: could not reach the ${store} store to confirm ownership — ask the user to retry` });
      return {
        eligible: false,
        code: SUBSCRIPTION_ERROR.STORE_VERIFICATION_FAILED,
        reason: SUBSCRIPTION_ERROR.STORE_VERIFICATION_FAILED,
        message: getMessage("storeVerificationFailed"),
        store,
        retryable: true,
        activeSubscription: null,
      };
    }
    // SUBSCRIPTION_ALLOW_TRANSFER lets the purchase move to this account. The
    // transfer itself happens in activateStoreSubscription; this pre-check must
    // agree, or the client is told "not eligible" and never reaches verify.
    if (ownerState === "live" && !transferAllowed()) {
      const err = ownedByAnotherAccountError(store);
      logSubscriptionEvent("BLOCKED", { store, plan: planCode, expertProfileId: auth.expertProfileId, note: `Before purchase: this ${store} subscription belongs to another account (expert=${String(owner.expertProfileId).slice(0, 8)}) and is still active` });
      return { eligible: false, code: err.code, reason: err.code, message: err.message, ...err.details, activeSubscription: null };
    }
    if (ownerState === "live") {
      log.info({ store, ownerExpertId: owner.expertProfileId, claimantExpertId: auth.expertProfileId }, "[eligibility] owner is live but transfer is enabled — allowing purchase");
    }
    if (!owner) {
      const own = await db.expertSubscription.findFirst({ where: { store, externalSubscriptionId: externalId, expertProfileId: auth.expertProfileId } });
      if (!own) {
        // Unknown to us: confirm with the store before letting the client proceed.
        const live = store === "google" ? await fetchGoogleState(externalId) : await fetchAppleState(externalId);
        if (!live) {
          logSubscriptionEvent("BLOCKED", { store, plan: planCode, expertProfileId: auth.expertProfileId, note: "Could not confirm this purchase with the store (store unreachable or purchase unknown) — purchase not started" });
          return {
            eligible: false,
            code: SUBSCRIPTION_ERROR.STORE_VERIFICATION_FAILED,
            reason: SUBSCRIPTION_ERROR.STORE_VERIFICATION_FAILED,
            message: getMessage("storeVerificationFailed"),
            activeSubscription: null,
          };
        }
      }
    }
  }

  // 2. This account's own entitlement + plan hierarchy
  const candidates = await db.expertSubscription.findMany({
    where: {
      expertProfileId: auth.expertProfileId,
      status: { in: ENTITLED_STATUSES },
      currentPeriodEnd: { gt: now },
    },
    include: { plan: true, pendingPlan: true },
    orderBy: { createdAt: "desc" },
  });
  const activeSub = candidates[0] ?? null;

  if (!activeSub) {
    return { eligible: true, code: null, reason: null, action: "purchase", activeSubscription: null };
  }

  const activeSubscription = {
    store: activeSub.store,
    planName: activeSub.plan.name,
    planCode: activeSub.plan.code,
    status: activeSub.status,
    currentPeriodEnd: toIso(activeSub.currentPeriodEnd),
    cancelAtPeriodEnd: activeSub.cancelAtPeriodEnd,
    managementUrl: getManagementUrl(activeSub.store),
    pendingPlanChange: toPendingPlanChange(activeSub),
  };

  // Website (Stripe) subscribers change plan / cancel on the website: no in-app purchase, upgrade or restore.
  if (activeSub.store === "stripe") {
    const err = managedOnWebError();
    return { eligible: false, code: err.code, reason: err.code, message: err.message, managedOnWeb: true, ...err.details, activeSubscription };
  }

  // Legacy callers (no planCode): any live subscription still blocks, as before.
  if (!planCode) {
    return { eligible: false, code: "ACTIVE_SUBSCRIPTION", reason: "ACTIVE_SUBSCRIPTION", activeSubscription };
  }

  // In-app downgrade (capable builds only): the lower plan starts when the paid period ends. Google needs the
  // current token and WITHOUT_PRORATION (the only non-charging mode between base plans of one subscription).
  if (supportsDowngrade && IN_APP_STORES.includes(activeSub.store)) {
    const relation = comparePlans(activeSub.plan.code, planCode);
    const google = activeSub.store === "google"
      ? { oldPurchaseToken: activeSub.externalSubscriptionId, replacementMode: "WITHOUT_PRORATION" }
      : {};
    const change = { store: activeSub.store, fromPlanCode: activeSub.plan.code, toPlanCode: String(planCode).toLowerCase(), ...google };
    if (relation === PLAN_CHANGE.DOWNGRADE) {
      if (activeSub.pendingPlan?.code === change.toPlanCode) {
        const code = SUBSCRIPTION_ERROR.DOWNGRADE_SCHEDULED;
        return { eligible: false, code, reason: code, message: getMessage("subscriptionDowngradeAlreadyScheduled"), activeSubscription };
      }
      return { eligible: true, code: null, reason: null, action: "downgrade", activeSubscription, downgrade: { ...change, effectiveAt: toIso(activeSub.pendingEffectiveAt ?? activeSub.currentPeriodEnd) } };
    }
    // Buying the current plan again while a downgrade waits cancels the downgrade.
    if (relation === PLAN_CHANGE.SAME && activeSub.pendingPlanId) {
      return { eligible: true, code: null, reason: null, action: "keep_current", activeSubscription, keepCurrent: change };
    }
  }

  const verdict = evaluatePlanChange(activeSub.plan.code, planCode);
  if (!verdict.allowed) {
    return {
      eligible: false,
      code: verdict.code,
      reason: verdict.code,
      message: getMessage(verdict.messageKey),
      activeSubscription,
    };
  }
  const isUpgrade = verdict.relation === PLAN_CHANGE.UPGRADE;
  return {
    eligible: true,
    code: null,
    reason: null,
    action: isUpgrade ? "upgrade" : "purchase",
    activeSubscription,
    // Google Play replaces the old purchase in-store; the client needs its token.
    // Apple upgrades inside the subscription group, so nothing extra is needed.
    ...(isUpgrade && activeSub.store === "google"
      ? { upgrade: { store: "google", fromPlanCode: activeSub.plan.code, toPlanCode: planCode, oldPurchaseToken: activeSub.externalSubscriptionId } }
      : isUpgrade
        ? { upgrade: { store: activeSub.store, fromPlanCode: activeSub.plan.code, toPlanCode: planCode } }
        : {}),
  };
}

/**
 * Restore / sync subscription — called by Flutter on "Restore Purchases" tap,
 * after login on a new device, or after returning from store settings.
 *
 * The route layer delegates Apple and Google restore directly to the respective
 * IAP verify controllers (POST /verify/apple | /verify/google), which already
 * handle idempotent upsert, cross-account conflict checks, and DB sync.
 *
 * This function handles only the Stripe case — fetching the current active
 * Stripe subscription from DB and returning its DTO so the Flutter UI refreshes.
 */
export async function restoreStripeSubscription(auth) {
  const db = getDb();
  const sub = await db.expertSubscription.findFirst({
    where: {
      expertProfileId: auth.expertProfileId,
      store: "stripe",
      status: { in: ["active", "grace_period"] },
    },
    include: { plan: true },
    orderBy: { createdAt: "desc" },
  });
  if (!sub) throw notFound("noActiveSubscription");
  return toExpertSubscriptionDto(sub, sub.plan);
}

/**
 * Legacy generic subscribe entry point (`POST /subscriptions`).
 *
 * DISABLED as an activation path. It previously minted an active subscription
 * from an unvalidated `receiptData` (`iap_stub_<uuid>`), which let any expert
 * grant themselves a paid plan for free — a revenue bypass. All real activations
 * MUST carry a verified store receipt, so this now hard-rejects and points the
 * caller at the store-specific verification endpoints:
 *   - Apple:  POST /api/v1/billing/subscriptions/verify/apple
 *   - Google: POST /api/v1/billing/subscriptions/verify/google
 *
 * Those controllers (appleIapController / googleIapController) do the full JWS/
 * receipt verification, replay protection, real expiry dates, plan reinstatement,
 * upgrade/downgrade, and search-eligibility flip.
 */
export async function subscribe() {
  throw badRequest("subscriptionRequiresStoreReceipt", "STORE_RECEIPT_REQUIRED");
}

export async function getMySubscription(auth, { includePending = false } = {}) {
  // Includes active, grace_period, and on_hold subscriptions (all represent
  // active entitlements where access should still be granted).
  const db = getDb();
  const subscription = await db.expertSubscription.findFirst({
    where: {
      expertProfileId: auth.expertProfileId,
      status: { in: ["active", "grace_period", "on_hold"] },
    },
    include: { plan: true, pendingPlan: true },
    orderBy: { createdAt: "desc" },
  });

  if (!subscription) throw notFound("noActiveSubscription");

  if (subscription.currentPeriodEnd < new Date() && subscription.status !== "grace_period" && subscription.status !== "on_hold") {
    await db.expertSubscription.update({
      where: { id: subscription.id },
      data: { status: "expired" },
    });
    throw notFound("noActiveSubscription");
  }

  const current = await reconcileSubscription(db, subscription);

  // A downgrade waits for the end of the paid period; show it as pending so the expert can see it was scheduled.
  // In-app (Apple/Google) downgrades are stored on the row, so they are always returned. Stripe's live in the
  // Stripe schedule: opt-in (?pending=1), since it costs a Stripe call and only the website needs it.
  let pendingPlanChange = IN_APP_STORES.includes(current.store) ? toPendingPlanChange(current) : null;
  if (includePending && current.store === "stripe" && current.externalSubscriptionId) {
    try {
      const change = await stripeSvc.getScheduledPriceChange(current.externalSubscriptionId);
      const plan = change ? await planForStripePrice(db, change.priceId) : null;
      if (plan) pendingPlanChange = { planCode: plan.code, planName: plan.name, effectiveAt: toIso(change.startsAt) };
    } catch (err) {
      log.warn({ err: err.message }, "[subscription] could not read the scheduled plan change");
    }
  }

  return {
    ...toExpertSubscriptionDto(current, current.plan),
    subscriptionManagementUrl: getManagementUrl(current.store),
    ...(includePending || IN_APP_STORES.includes(current.store) ? { pendingPlanChange } : {}),
  };
}

export async function getEarnings(auth, query) {
  const { page, limit, skip } = parsePagination(query);
  const db = getDb();

  // ── Filters ────────────────────────────────────────────────────────────────
  // Supported query params:
  //   ?dateFrom=2026-01-01   — start of date range (inclusive, ISO date)
  //   ?dateTo=2026-12-31     — end of date range (inclusive, ISO date)
  //   ?status=PAID|PENDING   — filter by billing status
  //   ?q=Jane                — search by customer first/last name (case-insensitive)

  const where = { expertProfileId: auth.expertProfileId };

  if (query.dateFrom || query.dateTo) {
    where.createdAt = {};
    if (query.dateFrom) {
      where.createdAt.gte = new Date(query.dateFrom);
    }
    if (query.dateTo) {
      // Include the full day of dateTo by advancing to midnight of next day
      const to = new Date(query.dateTo);
      to.setDate(to.getDate() + 1);
      where.createdAt.lt = to;
    }
  }

  // status filter maps PAID → billingStatus=charged, PENDING → everything else
  if (query.status === "PAID") {
    where.consultation = { billingStatus: "charged" };
  } else if (query.status === "PENDING") {
    where.consultation = { billingStatus: { not: "charged" } };
  }

  // Customer name search — filter via the nested consultation→customer relation
  if (query.q && query.q.trim().length > 0) {
    const term = query.q.trim();
    // Merge with any existing consultation filter
    where.consultation = {
      ...(where.consultation ?? {}),
      customer: {
        OR: [
          { firstName: { contains: term, mode: "insensitive" } },
          { lastName: { contains: term, mode: "insensitive" } },
        ],
      },
    };
  }

  const [rows, total] = await Promise.all([
    db.expertEarningsLedger.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
      include: {
        consultation: {
          include: {
            customer: { include: { avatarMedia: true } },
          },
        },
        payout: { select: { status: true } },
      },
    }),
    db.expertEarningsLedger.count({ where }),
  ]);

  const expert = await db.expertProfile.findUnique({
    where: { id: auth.expertProfileId },
    select: { currency: true },
  });

  const items = rows.map((row) => toEarningsEntryDto(row, expert?.currency || "USD"));
  return paginatedResult(items, { page, limit, total });
}

function _getGoogleAndroidPublisher() {
  const serviceAccount = process.env.SERVICE_ACCOUNT_JSON;
  if (!serviceAccount) throw new Error("SERVICE_ACCOUNT_JSON not configured");
  const credentials = JSON.parse(serviceAccount);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/androidpublisher"],
  });
  return google.androidpublisher({ version: "v3", auth });
}

/**
 * After a new subscription is committed to the DB, attempt to cancel any
 * pre-existing subscriptions on OTHER stores for the same expert.
 *
 * Must be called AFTER the Prisma transaction (never inside it) because
 * this makes outbound network calls to Apple / Google / Stripe.
 *
 * @param {Array} rows  - expertSubscription rows fetched before the transaction
 *                        (store, externalSubscriptionId).  All are already
 *                        status:"canceled" in the DB by the time this runs.
 * @returns {Array<{store, canceledAtStore, manualCancelRequired}>}
 */
export async function cancelSupersededSubscriptions(rows) {
  const results = [];

  for (const sub of rows) {
    if (sub.store === "google") {
      try {
        const packageName = process.env.GOOGLE_PACKAGE_NAME;
        const androidPublisher = _getGoogleAndroidPublisher();

        // Fetch the live purchase to get the store-side product ID (SKU),
        // which is required by the cancel endpoint and is not stored in our DB.
        const purchaseResp = await androidPublisher.purchases.subscriptionsv2.get({
          packageName,
          token: sub.externalSubscriptionId,
        });
        const productId = purchaseResp.data.lineItems?.[0]?.productId;
        if (!productId) throw new Error("productId missing from Google lineItems");

        await androidPublisher.purchases.subscriptions.cancel({
          packageName,
          subscriptionId: productId,
          token: sub.externalSubscriptionId,
        });
        log.info(
          { expertProfileId: sub.expertProfileId, subId: sub.id },
          "[cancelSuperseded] Google Play subscription canceled at store"
        );
        results.push({ store: "google", canceledAtStore: true, manualCancelRequired: false });
      } catch (err) {
        log.error(
          { expertProfileId: sub.expertProfileId, subId: sub.id, err: err.message },
          "[cancelSuperseded] Google Play store-side cancel failed — expert must cancel manually"
        );
        results.push({ store: "google", canceledAtStore: false, manualCancelRequired: true });
      }
    } else if (sub.store === "apple") {
      // Apple has no server-side subscription-cancel API.
      log.warn(
        { expertProfileId: sub.expertProfileId, subId: sub.id },
        "[cancelSuperseded] Apple subscription superseded — manual cancel required in iOS Settings"
      );
      results.push({ store: "apple", canceledAtStore: false, manualCancelRequired: true });
    } else if (sub.store === "stripe") {
      try {
        await stripeSvc.cancelStripeSubscriptionImmediate(sub.externalSubscriptionId);
        log.info(
          { expertProfileId: sub.expertProfileId, subId: sub.id },
          "[cancelSuperseded] Stripe subscription canceled at store"
        );
        results.push({ store: "stripe", canceledAtStore: true, manualCancelRequired: false });
      } catch (err) {
        log.error(
          { expertProfileId: sub.expertProfileId, subId: sub.id, err: err.message },
          "[cancelSuperseded] Stripe store-side cancel failed"
        );
        results.push({ store: "stripe", canceledAtStore: false, manualCancelRequired: true });
      }
    }
  }

  return results;
}

export async function cancelSubscription(auth) {
  const db = getDb();
  const subscription = await db.expertSubscription.findFirst({
    where: { expertProfileId: auth.expertProfileId, status: "active" },
    include: { plan: true },
    orderBy: { createdAt: "desc" },
  });

  if (!subscription) throw notFound("noActiveSubscriptionToCancel");

  // Apple / Google Play: the backend cannot cancel on the user's behalf and must
  // not claim it did. Point the client at the store; cancelAtPeriodEnd is only
  // flipped later by a verified notification / store status check.
  if (isStoreManaged(subscription.store)) {
    const current = await reconcileSubscription(db, subscription);
    return {
      ...toExpertSubscriptionDto(current, current.plan),
      cancellationConfirmed: current.cancelAtPeriodEnd === true,
      manualCancelRequired: current.cancelAtPeriodEnd !== true,
      subscriptionManagementUrl: getManagementUrl(current.store),
    };
  }

  // If already scheduled to cancel at period end, no-op
  if (subscription.cancelAtPeriodEnd) {
    return {
      ...toExpertSubscriptionDto(subscription, subscription.plan),
      cancellationConfirmed: true,
      manualCancelRequired: false,
      subscriptionManagementUrl: null,
    };
  }

  // Mark as cancel-at-period-end — expert keeps access until currentPeriodEnd
  const updated = await db.expertSubscription.update({
    where: { id: subscription.id },
    data: { cancelAtPeriodEnd: true },
    include: { plan: true },
  });

  // Tell the store to stop auto-renewing. Best-effort — DB is already updated.
  let manualCancelRequired = false;
  try {
    if (subscription.store === "stripe" && subscription.externalSubscriptionId) {
      await stripeSvc.setStripeCancelAtPeriodEnd(subscription.externalSubscriptionId);
    }
  } catch (err) {
    log.error(`[cancelSubscription] Store cancel failed (store=${subscription.store}): ${err.message}`);
    manualCancelRequired = true;
  }

  // Notify expert of the cancellation schedule — non-fatal
  try {
    const notifUrl = process.env.NOTIFICATION_SERVICE_URL ?? "http://localhost:4007";
    const periodEnd = updated.currentPeriodEnd
      ? new Date(updated.currentPeriodEnd).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })
      : "the end of your billing period";
    await internalPost(notifUrl, "/api/v1/notifications/dispatch", {
      userIds: [auth.userId],
      type: "subscription_cancelled",
      audience: "expert",
      title: "Subscription Cancelation Scheduled",
      body: `Your ${updated.plan.name} subscription will be canceled on ${periodEnd}. You retain access until then.`,
      data: { subscriptionId: updated.id, planId: updated.planId },
    });

    const userEmail = (await getDb().user.findUnique({ where: { id: auth.userId }, select: { email: true } }))?.email;
    if (userEmail) {
      const emailHtml = await renderEmailTemplate({
        title: "Subscription Cancelation Scheduled",
        bodyHtml: `<p>Your ${updated.plan.name} subscription will be canceled on ${periodEnd}. You retain access until then.</p>`,
      });
      await sendEmail({ category: "subscription",
        to: userEmail,
        subject: "Subscription Cancelation Scheduled",
        html: emailHtml,
      });
    }
  } catch (err) {
    log.error(`[cancelSubscription] Notification dispatch failed: ${err.message}`);
  }

  return {
    ...toExpertSubscriptionDto(updated, updated.plan),
    cancellationConfirmed: !manualCancelRequired,
    manualCancelRequired,
    subscriptionManagementUrl: null,
  };
}

/**
 * Called by a scheduled cron job (e.g. nightly).
 * Finds all active subscriptions where cancelAtPeriodEnd=true AND currentPeriodEnd
 * has passed, then flips them to 'canceled'.
 */
// Statuses that can still be billed or renewed.
const LIVE_SUBSCRIPTION_STATUSES = ["active", "grace_period", "on_hold"];

async function cancelStripeRows(db, rows) {
  const out = { canceled: 0, failed: 0 };
  for (const row of rows) {
    try {
      await stripeSvc.cancelStripeSubscriptionNow(row.externalSubscriptionId);
      await db.expertSubscription.update({
        where: { id: row.id },
        data: { status: "canceled", canceledAt: new Date(), cancelAtPeriodEnd: false },
      });
      out.canceled += 1;
    } catch (err) {
      // Row stays live so the daily sweep retries; ids only in the log.
      out.failed += 1;
      log.error(`[cancelStripeForDeletedUser] sub=${row.id} failed: ${err.message}`);
    }
  }
  return out;
}

/**
 * Stop Stripe billing for an account that was just deleted. Apple/Google subscriptions
 * cannot be cancelled server-side and are left alone (the user is told to cancel in the store).
 * Idempotent; failures keep the row live for the sweep below.
 */
export async function cancelStripeSubscriptionsForUser(userId) {
  const db = getDb();
  const rows = await db.expertSubscription.findMany({
    where: { store: "stripe", status: { in: LIVE_SUBSCRIPTION_STATUSES }, expert: { userId } },
    select: { id: true, externalSubscriptionId: true },
  });
  return cancelStripeRows(db, rows);
}

/** Safety net: accounts deleted before this hook existed, or whose Stripe call failed. */
export async function cancelStripeSubscriptionsForDeletedUsers({ limit = 100 } = {}) {
  const db = getDb();
  const rows = await db.expertSubscription.findMany({
    where: { store: "stripe", status: { in: LIVE_SUBSCRIPTION_STATUSES }, expert: { user: { status: "deleted" } } },
    select: { id: true, externalSubscriptionId: true },
    take: limit,
  });
  return cancelStripeRows(db, rows);
}

export async function expireSubscriptions() {
  const db = getDb();
  const now = new Date();

  // Capture which experts are losing their subscription before we flip status,
  // so we can revoke search eligibility for any left without an active plan.
  const expiring = await db.expertSubscription.findMany({
    where: {
      status: "active",
      cancelAtPeriodEnd: true,
      currentPeriodEnd: { lte: now },
    },
    select: { expertProfileId: true },
  });

  const result = await db.expertSubscription.updateMany({
    where: {
      status: "active",
      cancelAtPeriodEnd: true,
      currentPeriodEnd: { lte: now },
    },
    data: {
      status: "canceled",
      canceledAt: now,
    },
  });

  // Revoke search eligibility for experts who no longer hold any active
  // subscription. Discoverability requires an active plan (mirrors the
  // approval-time rule and the activation path in subscribeToPlan).
  const affectedExpertIds = [...new Set(expiring.map((s) => s.expertProfileId))];
  for (const expertProfileId of affectedExpertIds) {
    const stillActive = await db.expertSubscription.findFirst({
      where: { expertProfileId, status: "active" },
      select: { id: true },
    });
    if (!stillActive) {
      await db.expertProfile.updateMany({
        where: { id: expertProfileId, searchEligible: true },
        data: { searchEligible: false, availabilityStatus: "offline" },
      });
    }
  }

  // Safety sweep: revoke searchEligible for any experts who have searchEligible: true
  // but currently hold zero active subscriptions in the database.
  const orphanedEligible = await db.expertProfile.findMany({
    where: {
      searchEligible: true,
      subscriptions: {
        none: { status: "active" },
      },
    },
    select: { id: true },
  });
  if (orphanedEligible.length > 0) {
    await db.expertProfile.updateMany({
      where: { id: { in: orphanedEligible.map((e) => e.id) } },
      data: { searchEligible: false, availabilityStatus: "offline" },
    });
    log.info(`[billing] expireSubscriptions: reconciled ${orphanedEligible.length} orphaned searchEligible expert(s)`);
  }

  log.info(`[billing] expireSubscriptions: expired ${result.count} subscription(s) at ${now.toISOString()}`);
  for (const e of expiring) logSubscriptionEvent("EXPIRED", { expertProfileId: e.expertProfileId, note: "Cancelled subscription reached the end of its paid period" });

  // Notify each affected expert that their subscription has expired — non-fatal
  if (affectedExpertIds.length > 0) {
    try {
      const notifUrl = process.env.NOTIFICATION_SERVICE_URL ?? "http://localhost:4007";
      const db2 = getDb();
      const expertRows = await db2.expertProfile.findMany({
        where: { id: { in: affectedExpertIds } },
        select: { userId: true },
      });
      const userIds = expertRows.map((e) => e.userId).filter(Boolean);
      if (userIds.length > 0) {
        await internalPost(notifUrl, "/api/v1/notifications/dispatch", {
          userIds,
          type: "subscription_expired",
          audience: "expert",
          title: "Subscription Expired",
          body: "Your expert subscription has expired. Renew now to stay discoverable on XprtLink.",
          data: {},
        });

        // Emit socket event so online experts get an immediate availability update
        const msgUrl = process.env.MESSAGING_SERVICE_URL ?? "http://localhost:4005";
        for (const userId of userIds) {
          internalPost(msgUrl, "/internal/events/expert-subscription-expired", { userId }).catch(
            (e) => log.error(`[expireSubscriptions] Socket emit failed for userId=${userId}: ${e.message}`)
          );
        }

        const users = await db2.user.findMany({ where: { id: { in: userIds } }, select: { email: true } });
        for (const u of users) {
          if (u.email) {
            const emailHtml = await renderEmailTemplate({
              title: "Subscription Expired",
              bodyHtml: "<p>Your expert subscription has expired. Renew now to stay discoverable on XprtLink.</p>",
            });
            await sendEmail({ category: "subscription",
              to: u.email,
              subject: "Subscription Expired",
              html: emailHtml,
            }).catch(e => log.error(e));
          }
        }
      }
    } catch (err) {
      log.error(`[expireSubscriptions] Notification dispatch failed: ${err.message}`);
    }
  }

  // Deleted accounts must not keep being billed: retry any Stripe cancel that failed or was missed.
  let deletedAccounts = { canceled: 0, failed: 0 };
  try {
    deletedAccounts = await cancelStripeSubscriptionsForDeletedUsers();
  } catch (err) {
    log.error(`[expireSubscriptions] deleted-account sweep failed: ${err.message}`);
  }

  return { expired: result.count, deletedAccountsCanceled: deletedAccounts.canceled, deletedAccountsFailed: deletedAccounts.failed };
}

// ─────────────────────────────────────────────────────────────────────────────
// Durable settlement — failed-capture retry sweep
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Retry consultations that completed but were never charged.
 *
 * The room_close → capture handoff is best-effort (fire-and-forget internal HTTP).
 * If billing was down, the network blipped, or a transient Stripe error left a
 * consultation at billingStatus="failed", nothing re-attempts it. This sweep finds
 * those stuck rows and re-invokes the SAME captureConsultation() path — which is
 * idempotent (it no-ops on already-charged rows), so re-running is always safe.
 *
 * Selection window:
 *   - status = completed, billingStatus in (pending, failed), durationSeconds > 0
 *   - endedAt older than graceMinutes (don't race a capture still in flight)
 *   - endedAt newer than maxAgeDays (stop retrying genuinely uncollectible calls;
 *     no-hold rows have no card to charge and would otherwise be scanned forever)
 *
 * @returns {Promise<{scanned:number, charged:number, stillFailed:number, skipped:number}>}
 */
export async function retryFailedCaptures({
  graceMinutes = Number(process.env.CAPTURE_RETRY_GRACE_MINUTES || 2),
  maxAgeDays = Number(process.env.CAPTURE_MAX_AGE_DAYS || 7),
  limit = Number(process.env.CAPTURE_RETRY_BATCH || 100),
} = {}) {
  const db = getDb();
  const now = Date.now();
  const graceCutoff = new Date(now - graceMinutes * 60 * 1000);
  const ageCutoff = new Date(now - maxAgeDays * 24 * 60 * 60 * 1000);

  const stuck = await db.consultation.findMany({
    where: {
      status: "completed",
      billingStatus: { in: ["pending", "failed"] },
      durationSeconds: { gt: 0 },
      endedAt: { lt: graceCutoff, gt: ageCutoff },
    },
    select: { id: true, durationSeconds: true },
    orderBy: { endedAt: "asc" },
    take: limit,
  });

  let charged = 0;
  let stillFailed = 0;
  let skipped = 0;

  for (const c of stuck) {
    try {
      const result = await captureConsultation(c.id, c.durationSeconds);
      if (result?.captured) charged += 1;
      else if (result?.skipped) skipped += 1;
      else stillFailed += 1;
    } catch (err) {
      stillFailed += 1;
      log.error(`[retryFailedCaptures] ${c.id} threw: ${err.message}`);
    }
  }

  log.info(
    `[retryFailedCaptures] scanned=${stuck.length} charged=${charged} stillFailed=${stillFailed} skipped=${skipped}`
  );
  return { scanned: stuck.length, charged, stillFailed, skipped };
}

// ─────────────────────────────────────────────────────────────────────────────
// Durable settlement — payouts
// ─────────────────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Read the admin-configured payout cadence (integer days) from platform_settings.
 * Handles legacy enum strings ("weekly" etc.) and falls back to the default.
 */
export async function getPayoutScheduleDays() {
  const db = getDb();
  const row = await db.platformSetting.findUnique({ where: { key: "payoutSchedule" } });
  const value = row?.value;
  const legacyDays = { daily: 1, weekly: 7, monthly: 30 };
  if (typeof value === "string" && value in legacyDays) return legacyDays[value];
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 ? num : PAYOUT_SCHEDULE_DEFAULT_DAYS;
}

/** 00:00 UTC of the day containing `date`. */
export function startOfUtcDay(date) {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * An expert is due a scheduled payout when they have never been paid, or when
 * at least `days` whole days separate the day of their last payout from this
 * run's cut-off. A run is daily, so N=7 pays each expert once a week — counted
 * from their own last payout (manual or scheduled), not from a fixed weekday.
 */
export function isPayoutDue(lastPayoutAt, days, cutoff) {
  if (!lastPayoutAt) return true;
  return cutoff.getTime() - startOfUtcDay(lastPayoutAt).getTime() >= days * DAY_MS;
}

/**
 * Live Stripe readiness for sending `amountCents` to an expert.
 * @returns {Promise<{ready: boolean, reason: string|null, account: object|null}>}
 */
async function checkTransferReadiness(stripeAccountId) {
  if (!stripeAccountId) return { ready: false, reason: "no_connect_account", account: null };
  try {
    const account = await stripeSvc.getConnectAccountStatus(stripeAccountId);
    await cachePayoutReadiness(stripeAccountId, account.transfersActive);
    if (!account.transfersActive) return { ready: false, reason: "transfers_inactive", account };
    return { ready: true, reason: null, account };
  } catch (err) {
    log.error(`[payouts] Connect account ${stripeAccountId} lookup failed: ${err.message}`);
    return { ready: false, reason: "account_lookup_failed", account: null };
  }
}

/**
 * Create a `processing` payout and claim its ledger rows in one transaction.
 * Throws PAYOUT_CONFLICT (rolled back) if any row was claimed concurrently,
 * so the payout amount always equals the rows it owns.
 */
async function createPayoutForLedgerRows({ expertProfileId, currency, rows, periodEnd }) {
  return getDb().$transaction((tx) => claimRowsIntoPayout(tx, { expertProfileId, currency, rows, periodEnd }));
}

/** Same as createPayoutForLedgerRows, inside a caller's transaction. */
async function claimRowsIntoPayout(tx, { expertProfileId, currency, rows, periodEnd }) {
  const amountCents = rows.reduce((sum, r) => sum + r.netCents, 0);
  const periodStart = rows.reduce((min, r) => (r.createdAt < min ? r.createdAt : min), rows[0].createdAt);
  const created = await tx.expertPayout.create({
    data: { expertProfileId, amountCents, currency, periodStart, periodEnd, status: "processing" },
  });
  const claimed = await tx.expertEarningsLedger.updateMany({
    where: { id: { in: rows.map((r) => r.id) }, payoutId: null, holdReason: null },
    data: { payoutId: created.id },
  });
  if (claimed.count !== rows.length) throw conflict("payoutEarningsAlreadyClaimed", "PAYOUT_CONFLICT");
  return created;
}

/**
 * Split an unpaid earning so exactly `partCents` of it can be paid now: the
 * row keeps the remainder (still unpaid) and a new row with the same
 * consultation carries `partCents`. Gross and commission are split in
 * proportion, so gross − commission = net holds for both rows and the totals
 * are unchanged. Guarded on the row still being unpaid, unheld and unchanged.
 *
 * @returns the new row (id, netCents, createdAt) for the caller to claim
 */
async function splitLedgerRow(tx, row, partCents) {
  let partCommission = Math.round((row.grossCents * partCents) / row.netCents) - partCents;
  partCommission = Math.min(Math.max(partCommission, 0), row.commissionCents);
  const partGross = partCents + partCommission;

  const shrunk = await tx.expertEarningsLedger.updateMany({
    where: { id: row.id, payoutId: null, holdReason: null, netCents: row.netCents },
    data: {
      netCents: row.netCents - partCents,
      grossCents: row.grossCents - partGross,
      commissionCents: row.commissionCents - partCommission,
    },
  });
  if (shrunk.count !== 1) throw conflict("payoutEarningsAlreadyClaimed", "PAYOUT_CONFLICT");

  return tx.expertEarningsLedger.create({
    data: {
      expertProfileId: row.expertProfileId,
      consultationId: row.consultationId,
      grossCents: partGross,
      commissionCents: partCommission,
      netCents: partCents,
      // Same timestamp as the original, so it sorts and reports with it.
      createdAt: row.createdAt,
    },
    select: { id: true, netCents: true, createdAt: true },
  });
}

/**
 * Before re-sending a failed payout: if its transfer actually went out (the DB
 * write after it failed), mark it paid instead. Stripe's idempotency key only
 * lasts 24h, so without this a later retry would pay the expert twice.
 * Runs before readiness/balance checks — the balance that transfer used is gone.
 *
 * @returns {Promise<object|null>} the reconciled payout, or null to proceed
 */
async function reconcileSentTransfer(payout, logTag) {
  const existing = await stripeSvc.findTransferForPayout(payout.id);
  if (!existing || existing.reversed) return null;
  const updated = await getDb().expertPayout.update({
    where: { id: payout.id },
    data: { status: "paid", stripeTransferId: existing.id },
  });
  log.warn(`[${logTag}] payout ${payout.id} already transferred as ${existing.id} — reconciled, not re-sent`);
  return updated;
}

/**
 * Send (or re-send) the Stripe transfer for a payout. The idempotencyKey
 * `payout_<id>` makes a re-send return the original transfer instead of paying
 * twice. Flips the payout to `paid` or `failed` and notifies the expert.
 */
async function sendPayoutTransfer(payout, expert, logTag) {
  const db = getDb();
  try {
    const transfer = await stripeSvc.transferEarningsToExpertPayout({
      amountCents: payout.amountCents,
      currency: expert.currency || payout.currency || "usd",
      destinationStripeAccountId: expert.stripeAccountId,
      payoutId: payout.id,
    });
    const updated = await db.expertPayout.update({
      where: { id: payout.id },
      data: { status: "paid", stripeTransferId: transfer.id },
    });
    log.info(`[${logTag}] payout ${payout.id} → transfer ${transfer.id} $${(payout.amountCents / 100).toFixed(2)}`);

    if (expert.userId) {
      internalPost(NOTIFICATION_URL(), "/api/v1/notifications/dispatch", {
        userIds: [expert.userId],
        type: "payout_sent",
        audience: "expert",
        title: "Payout Sent",
        body: `Your earnings payout of $${(payout.amountCents / 100).toFixed(2)} is on its way to your bank.`,
        data: { payoutId: payout.id, amountCents: payout.amountCents },
      }).catch((e) => log.error(`[${logTag}] payout notify failed: ${e.message}`));
    }
    emailPayoutSent(updated, expert).catch((e) => log.error(`[${logTag}] payout email failed: ${e.message}`));
    return { ok: true, payout: updated, error: null };
  } catch (err) {
    // Ledger rows stay stamped so the amount is never doubled; the retry job
    // (or an admin retry) re-sends this same payout.
    const updated = await db.expertPayout.update({
      where: { id: payout.id },
      data: { status: "failed" },
    });
    log.error(`[${logTag}] transfer failed for payout ${payout.id}: ${err.message}`);
    // Alert admins on the first failure only — the daily retry job re-attempts
    // failed payouts for 14 days and must not send an email every time.
    if (payout.status !== "failed") {
      alertPayoutFailed(updated, err.message).catch((e) => log.error(`[${logTag}] payout failure alert failed: ${e.message}`));
    }
    return { ok: false, payout: updated, error: err.message };
  }
}

/**
 * Email the expert that a payout was sent: amount, date, and the consultations
 * it covers. Best-effort; the push notification is sent separately.
 */
async function emailPayoutSent(payout, expert) {
  if (!expert.userId) return;
  const db = getDb();
  const [user, rows] = await Promise.all([
    db.user.findUnique({ where: { id: expert.userId }, select: { email: true } }),
    db.expertEarningsLedger.findMany({
      where: { payoutId: payout.id },
      orderBy: { createdAt: "asc" },
      take: 50,
      select: {
        netCents: true,
        createdAt: true,
        consultation: { select: { customer: { select: { firstName: true, lastName: true } } } },
      },
    }),
  ]);
  if (!user?.email) return;

  const dateFmt = (d) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const esc = (v) => String(v ?? "").replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);
  const itemRows = rows
    .map((r) => {
      const c = r.consultation?.customer;
      const who = c ? `${c.firstName ?? ""} ${c.lastName ?? ""}`.trim() || "Consultation" : "Consultation";
      return `<tr><td style="padding:6px 0;color:#475569">${esc(dateFmt(r.createdAt))} · ${esc(who)}</td><td style="padding:6px 0;text-align:right;color:#0f172a">${esc(usd(r.netCents))}</td></tr>`;
    })
    .join("");

  const bodyHtml = `
<p>Good news — we've sent <strong>${esc(usd(payout.amountCents))}</strong> of your XprtLink earnings to your payout account on ${esc(dateFmt(payout.updatedAt ?? new Date()))}.</p>
${rows.length ? `<p style="margin-top:16px"><strong>Consultations included (${rows.length})</strong></p>
<table role="presentation" width="100%" style="border-collapse:collapse;font-size:14px">${itemRows}
<tr><td style="padding:8px 0;border-top:1px solid #e2e8f0"><strong>Total</strong></td><td style="padding:8px 0;border-top:1px solid #e2e8f0;text-align:right"><strong>${esc(usd(payout.amountCents))}</strong></td></tr></table>` : ""}`;

  const html = await renderEmailTemplate({
    title: "Payout Sent",
    badgeText: "Payout",
    bodyHtml,
    bottomNoteHtml:
      "<p>Funds usually reach your bank within a few business days, depending on your bank. You can track this payout in your Stripe payouts dashboard from the XprtLink app.</p>",
  });
  await sendEmail({ category: "payout",
    to: user.email,
    subject: getMessage("payoutSentEmailSubject", { amount: usd(payout.amountCents) }),
    html,
  });
}

/** Tell the support address a payout transfer failed (first failure only). */
async function alertPayoutFailed(payout, reason) {
  const expert = await getDb().expertProfile.findUnique({
    where: { id: payout.expertProfileId },
    select: { firstName: true, lastName: true },
  });
  const name = expert ? `${expert.firstName ?? ""} ${expert.lastName ?? ""}`.trim() : payout.expertProfileId;
  alertAdmins(getMessage("payoutFailedAlertSubject", { amount: usd(payout.amountCents) }), [
    `A payout of ${usd(payout.amountCents)} to ${name || "an expert"} failed.`,
    `Reason from Stripe: ${reason}`,
    `Payout: ${payout.id}. The system retries failed payouts daily for 14 days.`,
    "You can also retry it or mark it settled under Payouts in the admin portal.",
  ]);
}

/** Per-run cache of available platform balance, decremented as payouts are sent. */
function createBalanceTracker() {
  const cache = new Map();
  return {
    async available(currency) {
      const cur = (currency || "usd").toLowerCase();
      if (!cache.has(cur)) {
        const { availableCents } = await stripeSvc.getAvailableBalanceCents(cur);
        cache.set(cur, availableCents);
      }
      return cache.get(cur);
    },
    spend(currency, cents) {
      const cur = (currency || "usd").toLowerCase();
      cache.set(cur, (cache.get(cur) ?? 0) - cents);
    },
  };
}

/**
 * Scheduled payout run (daily cron). For every expert with unpaid earnings
 * created before 00:00 UTC today, and who is due per the admin cadence
 * (`payoutSchedule`, N days since their last payout):
 *   - skip, leaving earnings unpaid for a later run, when the expert has no
 *     Connect account, Stripe transfers are not active, or the platform's
 *     available balance cannot cover the payout (card funds still settling);
 *   - otherwise aggregate ALL their unpaid rows into one ExpertPayout and send
 *     one Stripe Connect transfer.
 *
 * There is deliberately no lower date bound: earnings that could not be paid
 * earlier (no account yet, reversed transfer) are always picked up again.
 * Money is never recomputed — netCents was settled per call.
 */
export async function runPayouts({ now = new Date() } = {}) {
  const db = getDb();
  const days = await getPayoutScheduleDays();
  const cutoff = startOfUtcDay(now);

  const unpaid = await db.expertEarningsLedger.findMany({
    // Held earnings (open chargeback) are skipped until the hold is released.
    where: { payoutId: null, holdReason: null, createdAt: { lt: cutoff } },
    select: { id: true, expertProfileId: true, netCents: true, createdAt: true },
  });

  const byExpert = new Map();
  for (const row of unpaid) {
    const rows = byExpert.get(row.expertProfileId) ?? [];
    rows.push(row);
    byExpert.set(row.expertProfileId, rows);
  }

  const summary = {
    scheduleDays: days,
    cutoff: cutoff.toISOString(),
    expertsConsidered: byExpert.size,
    payoutsCreated: 0,
    transfersSucceeded: 0,
    transfersFailed: 0,
    skippedNotDue: 0,
    skippedNoStripeAccount: 0,
    skippedTransfersInactive: 0,
    skippedInsufficientBalance: 0,
    skippedZero: 0,
    skippedDuplicate: 0,
    totalCents: 0,
  };
  const balance = createBalanceTracker();

  for (const [expertProfileId, rows] of byExpert) {
    const netCents = rows.reduce((sum, r) => sum + r.netCents, 0);
    if (netCents <= 0) {
      summary.skippedZero += 1;
      continue;
    }

    const [expert, lastPayout] = await Promise.all([
      db.expertProfile.findUnique({
        where: { id: expertProfileId },
        select: { stripeAccountId: true, currency: true, userId: true },
      }),
      db.expertPayout.findFirst({
        where: { expertProfileId },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      }),
    ]);

    if (!isPayoutDue(lastPayout?.createdAt, days, cutoff)) {
      summary.skippedNotDue += 1;
      continue;
    }

    const readiness = await checkTransferReadiness(expert?.stripeAccountId);
    if (!readiness.ready) {
      if (readiness.reason === "no_connect_account") summary.skippedNoStripeAccount += 1;
      else summary.skippedTransfersInactive += 1;
      log.warn(
        `[runPayouts] expert ${expertProfileId} not payable (${readiness.reason}${readiness.account ? ` due=${JSON.stringify(readiness.account.requirementsDue)}` : ""}) — leaving ${netCents}¢ unpaid`
      );
      continue;
    }

    const currency = expert.currency || "USD";
    let availableCents;
    try {
      availableCents = await balance.available(currency);
    } catch (err) {
      log.error(`[runPayouts] balance lookup failed: ${err.message}`);
      availableCents = 0;
    }
    if (availableCents < netCents) {
      summary.skippedInsufficientBalance += 1;
      log.warn(
        `[runPayouts] expert ${expertProfileId} owed ${netCents}¢ but platform available balance is ${availableCents}¢ — leaving unpaid until funds settle`
      );
      continue;
    }

    let payout;
    try {
      payout = await createPayoutForLedgerRows({ expertProfileId, currency, rows, periodEnd: cutoff });
    } catch (err) {
      if (err?.code === "P2002" || err?.code === "PAYOUT_CONFLICT") {
        summary.skippedDuplicate += 1;
        log.info(`[runPayouts] expert ${expertProfileId} earnings already claimed by another payout — skipping`);
        continue;
      }
      throw err;
    }

    summary.payoutsCreated += 1;
    summary.totalCents += netCents;
    balance.spend(currency, netCents);

    const result = await sendPayoutTransfer(payout, expert, "runPayouts");
    if (result.ok) summary.transfersSucceeded += 1;
    else summary.transfersFailed += 1;
  }

  log.info(
    `[runPayouts] cutoff=${summary.cutoff} days=${days} created=${summary.payoutsCreated} paid=${summary.transfersSucceeded} failed=${summary.transfersFailed} notDue=${summary.skippedNotDue} noAcct=${summary.skippedNoStripeAccount} inactive=${summary.skippedTransfersInactive} lowBalance=${summary.skippedInsufficientBalance}`
  );
  return summary;
}

/**
 * Re-attempt the Stripe transfer for payouts left in `failed` status by a prior
 * run (transient Stripe/network errors). Without this, a failed transfer strands
 * the expert's earnings: its ledger rows stay stamped with the payout, so
 * `runPayouts()` (which only scans `payoutId: null`) never revisits them.
 *
 * Only payouts that STILL OWN ledger rows are retried. A payout reversed by the
 * `transfer.reversed` webhook has had its rows returned to the unpaid pool — they
 * are re-paid by a fresh payout, so retrying the old row would double-pay.
 *
 * Idempotent and safe on a schedule (payout-scoped Stripe idempotencyKey).
 */
export async function reattemptFailedPayouts({
  maxAgeDays = Number(process.env.PAYOUT_RETRY_MAX_AGE_DAYS || 14),
  limit = Number(process.env.PAYOUT_RETRY_BATCH || 100),
} = {}) {
  const db = getDb();
  const cutoff = new Date(Date.now() - maxAgeDays * DAY_MS);

  const failed = await db.expertPayout.findMany({
    where: {
      status: "failed",
      createdAt: { gte: cutoff },
      ledgerEntries: { some: {} },
    },
    orderBy: { createdAt: "asc" },
    take: limit,
  });

  const summary = {
    scanned: failed.length,
    recovered: 0,
    stillFailed: 0,
    skippedNoStripeAccount: 0,
    skippedTransfersInactive: 0,
    skippedInsufficientBalance: 0,
  };
  const balance = createBalanceTracker();

  for (const payout of failed) {
    try {
      if (await reconcileSentTransfer(payout, "reattemptFailedPayouts")) {
        summary.recovered += 1;
        continue;
      }
    } catch (err) {
      log.error(`[reattemptFailedPayouts] reconcile lookup for ${payout.id} failed: ${err.message}`);
      summary.stillFailed += 1;
      continue;
    }

    const expert = await db.expertProfile.findUnique({
      where: { id: payout.expertProfileId },
      select: { stripeAccountId: true, currency: true, userId: true },
    });

    const readiness = await checkTransferReadiness(expert?.stripeAccountId);
    if (!readiness.ready) {
      if (readiness.reason === "no_connect_account") summary.skippedNoStripeAccount += 1;
      else summary.skippedTransfersInactive += 1;
      continue;
    }

    let availableCents = 0;
    try {
      availableCents = await balance.available(expert.currency || payout.currency);
    } catch (err) {
      log.error(`[reattemptFailedPayouts] balance lookup failed: ${err.message}`);
    }
    if (availableCents < payout.amountCents) {
      summary.skippedInsufficientBalance += 1;
      continue;
    }

    const result = await sendPayoutTransfer(payout, expert, "reattemptFailedPayouts");
    if (result.ok) {
      summary.recovered += 1;
      balance.spend(expert.currency || payout.currency, payout.amountCents);
    } else {
      summary.stillFailed += 1;
    }
  }

  log.info(
    `[reattemptFailedPayouts] scanned=${summary.scanned} recovered=${summary.recovered} stillFailed=${summary.stillFailed} noAcct=${summary.skippedNoStripeAccount} inactive=${summary.skippedTransfersInactive} lowBalance=${summary.skippedInsufficientBalance}`
  );
  return summary;
}

// ── Admin payout operations (called by admin-service over internal HTTP) ─────

/**
 * Throw a 400 explaining why this expert cannot be paid right now, if so.
 */
async function assertPayable(expert, amountCents) {
  if (!expert.stripeAccountId) throw badRequest("expertPayoutAccountMissing", "NO_CONNECT_ACCOUNT");
  const readiness = await checkTransferReadiness(expert.stripeAccountId);
  if (!readiness.ready) {
    const due = readiness.account?.requirementsDue?.join(", ") || "-";
    throw badRequest("expertPayoutAccountNotReady", "CONNECT_NOT_READY", undefined, { requirements: due });
  }
  const { availableCents } = await stripeSvc.getAvailableBalanceCents(expert.currency || "usd");
  if (availableCents < amountCents) {
    throw badRequest("platformBalanceInsufficient", "INSUFFICIENT_BALANCE", undefined, {
      available: `$${(availableCents / 100).toFixed(2)}`,
      needed: `$${(amountCents / 100).toFixed(2)}`,
    });
  }
}

/**
 * Unpaid balance and payout readiness for one expert — drives the admin
 * "Pay out now" panel.
 */
export async function getExpertPayoutSummary(expertProfileId) {
  const db = getDb();
  const expert = await db.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { id: true, stripeAccountId: true, currency: true },
  });
  if (!expert) throw notFound("expertProfileNotFound");

  const [unpaid, held, lastPayout, days] = await Promise.all([
    db.expertEarningsLedger.aggregate({
      where: { expertProfileId, payoutId: null, holdReason: null },
      _sum: { netCents: true },
      _count: { _all: true },
      _min: { createdAt: true },
    }),
    db.expertEarningsLedger.aggregate({
      where: { expertProfileId, payoutId: null, holdReason: { not: null } },
      _sum: { netCents: true },
    }),
    db.expertPayout.findFirst({ where: { expertProfileId }, orderBy: { createdAt: "desc" } }),
    getPayoutScheduleDays(),
  ]);

  const readiness = await checkTransferReadiness(expert.stripeAccountId);
  let platformAvailableCents = null;
  try {
    ({ availableCents: platformAvailableCents } = await stripeSvc.getAvailableBalanceCents(expert.currency || "usd"));
  } catch (err) {
    log.error(`[getExpertPayoutSummary] balance lookup failed: ${err.message}`);
  }

  const unpaidCents = unpaid._sum.netCents ?? 0;
  return {
    expertProfileId,
    currency: expert.currency || "USD",
    unpaidCents,
    unpaidEntries: unpaid._count._all,
    // Earnings on hold (open chargeback) — not payable until released.
    heldCents: held._sum.netCents ?? 0,
    oldestUnpaidAt: unpaid._min.createdAt,
    lastPayout: lastPayout ? toExpertPayoutDto(lastPayout) : null,
    scheduleDays: days,
    hasConnectAccount: Boolean(expert.stripeAccountId),
    transfersActive: readiness.ready,
    payoutsEnabled: readiness.account?.payoutsEnabled ?? false,
    requirementsDue: readiness.account?.requirementsDue ?? [],
    platformAvailableCents,
    canPayNow:
      unpaidCents > 0 && readiness.ready && platformAvailableCents !== null && platformAvailableCents >= unpaidCents,
  };
}

/**
 * Admin "Pay out now": pay an expert immediately, outside the schedule.
 *   - no amountCents → ALL unpaid earnings (clear the balance)
 *   - amountCents    → exactly that amount, oldest earnings first; if it ends
 *                      part-way through a call, that call's earning is split
 *                      and the remainder stays unpaid for a later payout.
 * Earnings on hold (open card dispute) are never included.
 */
export async function payExpertNow(expertProfileId, { adminUserId, amountCents } = {}) {
  const db = getDb();
  const expert = await db.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { stripeAccountId: true, currency: true, userId: true },
  });
  if (!expert) throw notFound("expertProfileNotFound");

  const rows = await db.expertEarningsLedger.findMany({
    where: { expertProfileId, payoutId: null, holdReason: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      expertProfileId: true,
      consultationId: true,
      grossCents: true,
      commissionCents: true,
      netCents: true,
      createdAt: true,
    },
  });
  const balanceCents = rows.reduce((sum, r) => sum + r.netCents, 0);
  if (rows.length === 0 || balanceCents <= 0) throw badRequest("noUnpaidEarnings", "NOTHING_TO_PAY");

  const custom = amountCents !== undefined && amountCents !== null;
  if (custom && (!Number.isInteger(amountCents) || amountCents <= 0)) {
    throw badRequest("payoutAmountInvalid", "INVALID_AMOUNT");
  }
  if (custom && amountCents > balanceCents) {
    throw badRequest("payoutAmountExceedsBalance", "AMOUNT_EXCEEDS_BALANCE", undefined, {
      balance: `$${(balanceCents / 100).toFixed(2)}`,
    });
  }
  const targetCents = custom ? amountCents : balanceCents;

  await assertPayable(expert, targetCents);

  let payout;
  try {
    payout = await db.$transaction(async (tx) => {
      // Oldest earnings first, whole calls while they fit; split the next one.
      const take = [];
      let total = 0;
      for (const row of rows) {
        if (total === targetCents) break;
        const room = targetCents - total;
        if (row.netCents <= room) {
          take.push(row);
          total += row.netCents;
        } else {
          take.push(await splitLedgerRow(tx, row, room));
          total += room;
        }
      }
      return claimRowsIntoPayout(tx, {
        expertProfileId,
        currency: expert.currency || "USD",
        rows: take,
        periodEnd: new Date(),
      });
    });
  } catch (err) {
    if (err?.code === "P2002" || err?.code === "PAYOUT_CONFLICT") {
      throw conflict("payoutEarningsAlreadyClaimed", "PAYOUT_CONFLICT");
    }
    throw err;
  }

  log.info(
    `[payExpertNow] admin ${adminUserId ?? "-"} paying expert ${expertProfileId} ${targetCents}¢ of ${balanceCents}¢ (payout ${payout.id})`
  );
  const result = await sendPayoutTransfer(payout, expert, "payExpertNow");
  return {
    payout: toExpertPayoutDto(result.payout),
    transferred: result.ok,
    error: result.error,
    remainingUnpaidCents: balanceCents - targetCents,
  };
}

/**
 * Admin "Retry transfer" for one failed payout. Refuses payouts that no longer
 * own ledger rows (reversed — those earnings are re-paid by a fresh payout).
 */
export async function retryPayout(payoutId, { adminUserId } = {}) {
  const db = getDb();
  const payout = await db.expertPayout.findUnique({
    where: { id: payoutId },
    include: { _count: { select: { ledgerEntries: true } } },
  });
  if (!payout) throw notFound("payoutNotFound");
  if (payout.status !== "failed") throw badRequest("payoutNotRetryable", "INVALID_STATUS");
  if (payout._count.ledgerEntries === 0) throw badRequest("payoutReversedNotRetryable", "PAYOUT_REVERSED");

  const reconciled = await reconcileSentTransfer(payout, "retryPayout");
  if (reconciled) return { payout: toExpertPayoutDto(reconciled), transferred: true, error: null };

  const expert = await db.expertProfile.findUnique({
    where: { id: payout.expertProfileId },
    select: { stripeAccountId: true, currency: true, userId: true },
  });
  if (!expert) throw notFound("expertProfileNotFound");
  await assertPayable(expert, payout.amountCents);

  log.info(`[retryPayout] admin ${adminUserId ?? "-"} retrying payout ${payoutId}`);
  const result = await sendPayoutTransfer(payout, expert, "retryPayout");
  return { payout: toExpertPayoutDto(result.payout), transferred: result.ok, error: result.error };
}

const DEFAULT_WEB_CHECKOUT_ORIGINS = ["https://xprtlink.com", "https://www.xprtlink.com"];

/** Origins a web checkout may return to: explicit env list, else CORS_ORIGIN, plus local dev hosts outside production. */
function allowedCheckoutOrigins() {
  const explicit = (process.env.WEB_CHECKOUT_ALLOWED_ORIGINS ?? "")
    .split(",").map((o) => o.trim()).filter(Boolean);
  const cors = (process.env.CORS_ORIGIN ?? "")
    .split(",").map((o) => o.trim()).filter((o) => o && o !== "*");
  const origins = new Set([...explicit, ...(explicit.length ? [] : cors), ...DEFAULT_WEB_CHECKOUT_ORIGINS]);
  if (process.env.NODE_ENV !== "production") {
    ["http://localhost:8099", "http://127.0.0.1:8099"].forEach((o) => origins.add(o));
  }
  return origins;
}

/** Validates a checkout return link: absolute http(s), no credentials, origin on the allowlist. */
function parseCheckoutReturnUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw badRequest("checkoutUrlNotAllowed", "CHECKOUT_URL_NOT_ALLOWED");
  }
  const okProtocol = url.protocol === "https:" || (url.protocol === "http:" && process.env.NODE_ENV !== "production");
  if (!okProtocol || url.username || url.password || !allowedCheckoutOrigins().has(url.origin)) {
    throw badRequest("checkoutUrlNotAllowed", "CHECKOUT_URL_NOT_ALLOWED");
  }
  return url;
}

/**
 * Creates a Stripe Checkout Session for a web subscription purchase.
 * The session URL is returned to the client for redirect.  Subscription
 * activation happens in handleStripeWebhook on checkout.session.completed.
 */
const WEBSITE_INTEREST_CATEGORY = "website_plans_interest";

/**
 * Plans hidden on the website: tell the expert we'll be in touch. Sent at most
 * once per address — a sent/dev-skipped log row counts, a failed one is retried.
 * The recipient always comes from the account, never the request.
 */
export async function sendWebsitePlansInterestEmail(auth) {
  if (await isWebsitePlansEnabled()) return { sent: false, reason: "plans_enabled" };
  const db = getDb();
  const user = await db.user.findUnique({
    where: { id: auth.userId },
    select: { email: true, expertProfile: { select: { firstName: true } } },
  });
  if (!user?.email) return { sent: false, reason: "no_email" };
  const already = await db.emailLog.count({
    where: { toEmail: user.email, category: WEBSITE_INTEREST_CATEGORY, status: { in: ["sent", "skipped"] } },
  });
  if (already > 0) return { sent: false, reason: "already_sent" };

  const firstName = user.expertProfile?.firstName || "there";
  const supportEmail = await getSupportEmail();
  const html = await renderEmailTemplate({
    title: "Thanks for your interest in XprtLink",
    bodyHtml: `<p>Hi ${escapeHtml(firstName)},</p>`
      + "<p>Thank you for your interest in joining XprtLink as an expert. Your profile is approved, and our team will get back to you shortly with the next steps for activating your membership.</p>"
      + `<p>Questions in the meantime? Reach us at <a href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a>.</p>`,
    badgeText: "We'll be in touch",
  });
  await sendEmail({
    category: WEBSITE_INTEREST_CATEGORY,
    to: user.email,
    subject: "Thanks for your interest in XprtLink",
    text: `Hi ${firstName},\n\nThank you for your interest in joining XprtLink as an expert. Your profile is approved, and our team will get back to you shortly with the next steps for activating your membership.\n\nQuestions? ${supportEmail}`,
    html,
  });
  return { sent: true };
}

export async function createStripeCheckoutSession(auth, { planCode, successUrl, cancelUrl }) {
  const db = getDb();

  // Validate return links before any DB/Stripe work — Stripe redirects the
  // browser to these after payment, so they must stay on our own origins.
  const successTarget = parseCheckoutReturnUrl(successUrl);
  const cancelTarget = parseCheckoutReturnUrl(cancelUrl);
  successTarget.searchParams.set("session_id", "{CHECKOUT_SESSION_ID}");

  // Check for existing active subscription before any Stripe calls — prevents
  // double-billing IAP subscribers and gives a clearer error than Stripe config issues.
  const existing = await db.expertSubscription.findFirst({
    where: { expertProfileId: auth.expertProfileId, status: { in: ENTITLED_STATUSES } },
  });
  if (existing) throw conflict("subscriptionAlreadyActive", "SUBSCRIPTION_ALREADY_ACTIVE");

  const plan = await db.subscriptionPlan.findFirst({
    where: { code: planCode, isActive: true },
  });
  if (!plan) throw notFound("planNotFound");
  if (!plan.stripePriceId) throw badRequest("planNotAvailableOnWeb", "PLAN_NO_STRIPE_PRICE");

  // Resolve expert name + email for Stripe customer
  const expert = await db.expertProfile.findUnique({
    where: { id: auth.expertProfileId },
    select: { userId: true, firstName: true, lastName: true },
  });
  const user = await db.user.findUnique({
    where: { id: expert.userId },
    select: { email: true },
  });

  const customer = await stripeSvc.getOrCreateStripeCustomer({
    email: user.email,
    name: `${expert.firstName ?? ""} ${expert.lastName ?? ""}`.trim() || undefined,
    metadata: { expertProfileId: auth.expertProfileId, userId: auth.userId },
    matchKey: "expertProfileId",
  });

  // One free trial per expert: any earlier subscription (any store, any status) uses it up.
  const priorSub = await db.expertSubscription.findFirst({
    where: { expertProfileId: auth.expertProfileId },
    select: { id: true },
  });
  const trialDays = priorSub ? 0 : Math.max(0, plan.webTrialDays ?? 0);

  const session = await stripeSvc.createCheckoutSession({
    trialDays,
    customerId: customer.id,
    priceId: plan.stripePriceId,
    // URLSearchParams percent-encodes the braces Stripe substitutes; restore them.
    successUrl: successTarget.toString().replace("%7BCHECKOUT_SESSION_ID%7D", "{CHECKOUT_SESSION_ID}"),
    cancelUrl: cancelTarget.toString(),
    metadata: {
      expertProfileId: auth.expertProfileId,
      userId: auth.userId,
      planId: plan.id,
      planCode,
    },
    // Same retry returns the same open session (no double subscription); the URLs
    // are part of the key because Stripe rejects a reused key with new params.
    // The price and trial length are keyed too: an admin price change must not collide with
    // an earlier key that carried different params.
    idempotencyKey: `checkout_${auth.expertProfileId}_${plan.id}_${createHash("sha256")
      .update(`${successTarget}|${cancelTarget}|${plan.stripePriceId}|${trialDays}`).digest("hex").slice(0, 16)}`,
  });

  return { checkoutUrl: session.url, sessionId: session.id };
}

/**
 * The portal configuration for this subscriber: plan switching offers each plan's latest Price (plus the
 * subscriber's own current Price for their own plan), built by ensurePortalConfiguration from the Dashboard's
 * settings. Never blocks the portal: on any failure it falls back to the configured/default portal.
 */
async function portalConfigurationFor(db, subscription) {
  const fallback = process.env.STRIPE_PORTAL_CONFIGURATION_ID || undefined;
  try {
    const plans = await db.subscriptionPlan.findMany({ where: { isActive: true, stripePriceId: { not: null } } });
    const current = await stripeSvc.getSubscriptionPrice(subscription.externalSubscriptionId);
    const products = await buildPortalProducts({ plans, current, productOfPrice: stripeProductOfPrice });
    if (products.length === 0) return fallback;
    return await stripeSvc.ensurePortalConfiguration({ products, baseConfigurationId: fallback });
  } catch (err) {
    log.warn({ err: err.message }, "[portal] could not build a per-subscriber portal configuration; using the default portal");
    return fallback;
  }
}

/**
 * Opens the Stripe-hosted Customer Portal for the expert's website (Stripe) subscription.
 * Store-managed (Apple / Google) subscriptions are not manageable here — the app/store owns those.
 * The return link must be on our own origins, same allowlist as checkout.
 */
export async function createStripePortalSession(auth, { returnUrl }) {
  const returnTarget = parseCheckoutReturnUrl(returnUrl);
  const db = getDb();
  const subscription = await db.expertSubscription.findFirst({
    where: { expertProfileId: auth.expertProfileId, store: "stripe", status: { in: ENTITLED_STATUSES } },
    orderBy: { createdAt: "desc" },
  });
  if (!subscription?.externalSubscriptionId) throw notFound("noStripeSubscriptionToManage");

  const session = await stripeSvc.createBillingPortalSession({
    stripeSubscriptionId: subscription.externalSubscriptionId,
    returnUrl: returnTarget.toString(),
    configurationId: await portalConfigurationFor(db, subscription),
  });
  return { portalUrl: session.url };
}

/**
 * Admin: set the website price + free-trial length of a plan. Creates (or reuses) the Stripe
 * Price first so the displayed price and the charged price can never drift apart. Existing
 * web subscribers keep the Price they signed up on.
 */
export async function setPlanWebPricing(planId, { webPriceMonthlyCents, webTrialDays }) {
  const db = getDb();
  const plan = await db.subscriptionPlan.findUnique({ where: { id: planId } });
  if (!plan) throw notFound("subscriptionPlanNotFound");

  const data = {};
  if (webPriceMonthlyCents !== undefined) {
    if (!Number.isInteger(webPriceMonthlyCents) || webPriceMonthlyCents < 100 || webPriceMonthlyCents > 1000000) {
      throw badRequest("validationFailed", "INVALID_WEB_PRICE");
    }
    const { productId, priceId } = await stripeSvc.ensureMonthlyPrice({
      stripeProductId: plan.stripeProductId,
      planCode: plan.code,
      planName: plan.name,
      amountCents: webPriceMonthlyCents,
    });
    Object.assign(data, { webPriceMonthlyCents, stripeProductId: productId, stripePriceId: priceId });
  }
  if (webTrialDays !== undefined) {
    if (!Number.isInteger(webTrialDays) || webTrialDays < 0 || webTrialDays > 730) {
      throw badRequest("validationFailed", "INVALID_TRIAL_DAYS");
    }
    data.webTrialDays = webTrialDays;
  }
  return db.subscriptionPlan.update({ where: { id: planId }, data });
}

/** The signed-in expert's payouts (money actually sent to their bank). */
export async function listMyPayouts(auth, query) {
  const { page, limit, skip } = parsePagination(query);
  const db = getDb();
  const where = { expertProfileId: auth.expertProfileId };
  const [rows, total] = await Promise.all([
    db.expertPayout.findMany({ where, orderBy: { createdAt: "desc" }, skip, take: limit }),
    db.expertPayout.count({ where }),
  ]);
  return paginatedResult(rows.map(toExpertPayoutDto), { page, limit, total });
}
