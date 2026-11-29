const test = require("node:test");
const assert = require("node:assert/strict");

process.env.ADMIN_USER = process.env.ADMIN_USER || "test-admin";
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-password";
const { normalizeAddress, isOptedOut, isOptOutRequest, registerOptOut } = require("./server");

test("normaliza e-mails sem distinguir maiúsculas", () => {
  assert.equal(normalizeAddress("email", " Pessoa@Example.com "), "pessoa@example.com");
});

test("normaliza números internacionais com formatos equivalentes", () => {
  assert.equal(
    normalizeAddress("sms", "+351 912-345-678"),
    normalizeAddress("sms", "00351 912 345 678")
  );
});

test("aceita palavras de cancelamento exatas e ignora texto comum", () => {
  assert.equal(isOptOutRequest("  stop "), true);
  assert.equal(isOptOutRequest("Párar"), true);
  assert.equal(isOptOutRequest("please stop"), false);
});

test("registo é idempotente e limitado ao canal", () => {
  const db = { optOuts: [] };
  assert.equal(registerOptOut(db, "sms", "+351912345678", "test"), true);
  assert.equal(registerOptOut(db, "sms", "00351912345678", "test"), false);
  assert.equal(isOptedOut(db, "sms", "+351 912 345 678"), true);
  assert.equal(isOptedOut(db, "whatsapp", "+351 912 345 678"), false);
});
