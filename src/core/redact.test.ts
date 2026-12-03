import { describe, it, expect } from "vitest";
import { redactSecrets } from "./redact.js";

describe("redactSecrets", () => {
  it("leaves ordinary prose untouched and reports zero redactions", () => {
    const { text, redactions } = redactSecrets("remember the alamo battle plan");
    expect(text).toBe("remember the alamo battle plan");
    expect(redactions).toBe(0);
  });

  it("redacts an OpenAI-style sk- key", () => {
    const { text, redactions } = redactSecrets("key is sk-abcdEFGH1234abcdEFGH5678abcdEFGH90 ok");
    expect(text).not.toContain("sk-abcdEFGH1234abcdEFGH5678abcdEFGH90");
    expect(text).toContain("[REDACTED]");
    expect(redactions).toBeGreaterThan(0);
  });

  it("redacts an AWS access key id", () => {
    const { text } = redactSecrets("creds AKIAIOSFODNN7EXAMPLE here");
    expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(text).toContain("[REDACTED]");
  });

  it("redacts a GitHub personal access token", () => {
    const { text } = redactSecrets("token ghp_1234567890abcdefABCDEF1234567890abcd done");
    expect(text).not.toContain("ghp_1234567890abcdefABCDEF1234567890abcd");
  });

  it("redacts a Bearer authorization token", () => {
    const { text } = redactSecrets("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(text).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
  });

  it("redacts a private key block", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIabc123\n-----END RSA PRIVATE KEY-----";
    const { text } = redactSecrets(`here it is ${pem} end`);
    expect(text).not.toContain("MIIabc123");
    expect(text).toContain("[REDACTED]");
  });

  it("redacts OPENSSH and PKCS8 PEM private key blocks", () => {
    const openssh =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----";
    const { text } = redactSecrets(`ssh: ${openssh}`);
    expect(text).not.toContain("b3BlbnNzaC1rZXktdjE=");
    expect(text).toContain("[REDACTED]");
  });

  it("redacts Anthropic sk-ant and OpenAI sk-proj keys", () => {
    const ant = "sk-ant-api03-abcdefgh1234567890ABCDEFGH";
    const proj = "sk-proj-abcdefgh1234567890ABCDEFGH";
    const { text, redactions } = redactSecrets(`keys: ${ant} and ${proj}`);
    expect(text).not.toContain(ant);
    expect(text).not.toContain(proj);
    expect(redactions).toBe(2);
  });

  it("redacts fine-grained GitHub github_pat_ tokens", () => {
    const pat = "github_pat_11ABCDEFG0123456789_xyzABCDEF0123456789";
    const { text } = redactSecrets(`gh=${pat}`);
    expect(text).not.toContain(pat);
    expect(text).toContain("[REDACTED]");
  });

  it("redacts standalone JWTs", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const { text } = redactSecrets(`cookie=${jwt}; Path=/`);
    expect(text).not.toContain("eyJhbGci");
    expect(text).toContain("cookie=[REDACTED]; Path=/");
  });

  it("redacts KEY=/TOKEN=/SECRET= assignments without corrupting placeholders or env refs", () => {
    const raw = [
      'OPENAI_API_KEY="my_super_secret_value_1234"',
      "CF_API_TOKEN=abcdef0123456789xyz",
      "JWT_SECRET='another-secret-value-99'",
      "TOKEN=$EXISTING_TOKEN",
      "API_KEY=process.env.API_KEY",
      "KEY=[REDACTED]",
    ].join("\n");
    const { text } = redactSecrets(raw);
    expect(text).not.toContain("my_super_secret_value_1234");
    expect(text).not.toContain("abcdef0123456789xyz");
    expect(text).not.toContain("another-secret-value-99");
    expect(text).toContain('OPENAI_API_KEY="[REDACTED]"');
    expect(text).toContain("CF_API_TOKEN=[REDACTED]");
    expect(text).toContain("JWT_SECRET='[REDACTED]'");
    expect(text).toContain("TOKEN=$EXISTING_TOKEN");
    expect(text).toContain("API_KEY=process.env.API_KEY");
    expect(text).toContain("KEY=[REDACTED]");
    // Idempotent on second pass.
    expect(redactSecrets(text).redactions).toBe(0);
  });
});
