/**
 * Secrets loader.
 * Phase 1: reads process.env.
 * Later: same API can load from AWS Secrets Manager without changing call sites.
 */
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { Agent } from "https";

// ------------------------------------------------------------------
// Configuration – read from env (add placeholders in .env.example)
// ------------------------------------------------------------------
const AWS_REGION = process.env.AWS_SECRETS_MANAGER_REGION ?? "us-west-2";
const AWS_SECRET_NAME = process.env.AWS_SECRETS_MANAGER_NAME ?? "xpertlink/backend";
// Optional endpoint for local mocks (LocalStack, etc.)
const AWS_ENDPOINT = process.env.AWS_SECRETS_MANAGER_ENDPOINT;

let cachedSecret = null;

export async function loadSecret() {
  if (cachedSecret) return cachedSecret;

  const credentials = process.env.AWS_SECRETS_MANAGER_ACCESS_KEY_ID && process.env.AWS_SECRETS_MANAGER_SECRET_ACCESS_KEY
    ? {
        accessKeyId: process.env.AWS_SECRETS_MANAGER_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRETS_MANAGER_SECRET_ACCESS_KEY,
      }
    : undefined;

  const client = new SecretsManagerClient({
    region: AWS_REGION,
    endpoint: AWS_ENDPOINT, // undefined → uses real AWS endpoint
    credentials,
    requestHandler: new NodeHttpHandler({
      httpsAgent: new Agent({ family: 4 })
    }),
  });

  try {
    const cmd = new GetSecretValueCommand({ SecretId: AWS_SECRET_NAME });
    const resp = await client.send(cmd);
    cachedSecret = JSON.parse(resp.SecretString ?? "{}");
    // Code that reads process.env directly (Apple, FCM, SERVICE_SECRET, …) needs the values there too.
    const filled = applySecretToEnv(cachedSecret);
    console.info(`[Secrets] Loaded ${Object.keys(cachedSecret).length} keys from AWS Secrets Manager "${AWS_SECRET_NAME}"; ${filled.length} not set in .env: ${filled.join(", ") || "none"}`);
    return cachedSecret;
  } catch (error) {
    console.warn(`[Secrets] Unable to fetch from AWS Secrets Manager (${error.name || 'Error'}) – falling back to local .env`);
    cachedSecret = {}; // Use fallback
  }
  return cachedSecret;
}

/**
 * Copy secret values into `env` for keys that are unset or empty, so .env still wins.
 * Returns the key names it filled (never values).
 */
export function applySecretToEnv(secret, env = process.env) {
  const filled = [];
  for (const [key, value] of Object.entries(secret ?? {})) {
    if ((env[key] !== undefined && env[key] !== "") || value === null || value === undefined) continue;
    env[key] = typeof value === "object" ? JSON.stringify(value) : String(value);
    filled.push(key);
  }
  return filled;
}

export async function getSecret(key, fallback = undefined) {
  // Prefer explicit env var – useful for dev overrides
  const envVal = process.env[key];
  if (envVal !== undefined && envVal !== "") return envVal;

  const secretObj = await loadSecret();
  return secretObj[key] ?? fallback;
}

export function getSecretSync(key, fallback = undefined) {
  const envVal = process.env[key];
  if (envVal !== undefined && envVal !== "") return envVal;

  if (!cachedSecret) {
    // console.warn(`[Secrets] getSecretSync called before async load for key ${key} – returning fallback`);
    return fallback;
  }
  return cachedSecret[key] ?? fallback;
}
