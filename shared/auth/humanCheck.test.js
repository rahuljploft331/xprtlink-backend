import { beforeAll, describe, expect, it } from "vitest";
import { evaluateHumanCheck, humanCheckForSms, issueHumanCheckToken, requestSendsSms } from "./humanCheck.js";
import { deliverOtp } from "./otpDelivery.js";

beforeAll(() => {
  process.env.JWT_SECRET ||= "test-secret";
});

const aged = () => issueHumanCheckToken(Date.now() - 10_000);

describe("evaluateHumanCheck", () => {
  it("passes a human once, then rejects reuse", () => {
    const hc = { token: aged(), k: 12, p: 3, hp: "" };
    expect(evaluateHumanCheck(hc)).toEqual([]);
    expect(evaluateHumanCheck(hc)).toEqual(["reused"]);
  });
  it("flags missing, forged and tampered tokens without throwing", () => {
    expect(evaluateHumanCheck(undefined)).toEqual(["missing"]);
    expect(evaluateHumanCheck({ token: "1.2.3", k: 1 })).toEqual(["invalid"]);
    const [, nonce, sig] = aged().split(".");
    expect(evaluateHumanCheck({ token: `${Date.now() - 60_000}.${nonce}.${sig}`, k: 1 })).toEqual(["invalid"]);
    const [iat, n2, s2] = aged().split(".");
    expect(evaluateHumanCheck({ token: `${iat}.${n2}.${"é".repeat(s2.length)}`, k: 1 })).toEqual(["invalid"]);
  });
  it("flags scripted timing and behaviour", () => {
    expect(evaluateHumanCheck({ token: issueHumanCheckToken(), k: 5 })).toEqual(["too_fast"]);
    expect(evaluateHumanCheck({ token: issueHumanCheckToken(Date.now() - 7 * 3600_000), k: 5 })).toEqual(["expired"]);
    expect(evaluateHumanCheck({ token: aged(), k: 5, hp: "x" })).toEqual(["honeypot"]);
    expect(evaluateHumanCheck({ token: aged() })).toEqual(["no_interaction"]);
  });
});

describe("humanCheckForSms", () => {
  const run = (mode, headers, body) => {
    process.env.HUMAN_CHECK_MODE = mode;
    let out;
    humanCheckForSms({ headers, body, originalUrl: "/x", ip: "1.1.1.1" }, null, (e) => { out = e ? e.code : "next"; });
    return out;
  };
  const web = { origin: "https://xprtlink.com" };
  const phone = "+14155552671";

  it("only gates browser requests that would text a phone", () => {
    expect(requestSendsSms({ phone, otpChannel: "email" })).toBe(false);
    expect(run("enforce", web, { phone })).toBe("HUMAN_CHECK_FAILED");
    expect(run("enforce", web, { phone, humanCheck: { token: aged(), p: 1 } })).toBe("next");
    expect(run("enforce", {}, { phone })).toBe("next");
    expect(run("enforce", web, { email: "a@b.co" })).toBe("next");
  });
  it("never blocks in log mode", () => {
    expect(run("log", web, { phone })).toBe("next");
  });
});

describe("SMS OTP +1 guard", () => {
  it("rejects non-+1 numbers before Twilio", async () => {
    for (const p of ["+221771234567", "+923001234567", "+1415555267", "+441234567890"]) {
      await expect(deliverOtp({ phone: p, purpose: "verify_phone", channel: "phone" })).rejects.toMatchObject({ code: "SMS_COUNTRY_NOT_SUPPORTED" });
    }
  });
});
