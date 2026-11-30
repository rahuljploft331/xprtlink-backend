import { describe, it, expect } from "vitest";
import { applySecretToEnv } from "./secrets.js";

describe("applySecretToEnv", () => {
  it("fills only unset or empty keys, so .env wins", () => {
    const env = { JWT_SECRET: "from-env", SERVICE_SECRET: "" };
    const filled = applySecretToEnv(
      { JWT_SECRET: "from-sm", SERVICE_SECRET: "sm-service", ZEGO_APP_ID: 123, SERVICE_ACCOUNT_JSON: { a: 1 }, EMPTY: null },
      env,
    );
    expect(env).toEqual({ JWT_SECRET: "from-env", SERVICE_SECRET: "sm-service", ZEGO_APP_ID: "123", SERVICE_ACCOUNT_JSON: '{"a":1}' });
    expect(filled).toEqual(["SERVICE_SECRET", "ZEGO_APP_ID", "SERVICE_ACCOUNT_JSON"]);
  });

  it("handles a missing secret", () => {
    expect(applySecretToEnv(undefined, {})).toEqual([]);
  });
});
