import { describe, expect, it } from "vitest";
import { createAwsIntegrationSchema, createCompanyIntegrationSchema } from "./company-integrations.js";

const roleArn = "arn:aws:iam::611987108860:role/paperclip-phantom-inventory-ro";

describe("createCompanyIntegrationSchema", () => {
  it("accepts AWS STS assume-role config", () => {
    const parsed = createCompanyIntegrationSchema.parse({
      provider: "aws",
      externalRef: roleArn,
      config: {
        externalId: "b762fa18-2dbd-4226-84fd-3063c42df239",
        region: "us-east-1",
        sessionDurationSeconds: 3600,
        workerPrincipalArn: "arn:aws:iam::611987108860:role/paperclip-worker-execution",
      },
    });

    expect(parsed.provider).toBe("aws");
    expect(parsed.externalRef).toBe(roleArn);
  });

  it("rejects AWS integrations without externalId", () => {
    const result = createCompanyIntegrationSchema.safeParse({
      provider: "aws",
      externalRef: roleArn,
      config: {
        region: "us-east-1",
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects AWS integrations with invalid role ARN", () => {
    const result = createAwsIntegrationSchema.safeParse({
      provider: "aws",
      externalRef: "not-a-role-arn",
      config: {
        externalId: "company-1",
      },
    });

    expect(result.success).toBe(false);
  });
});
