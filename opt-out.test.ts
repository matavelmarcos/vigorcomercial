import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeAddress,
  isOptedOut,
  isOptOutRequest,
  registerOptOut,
  withinBusinessHours,
} from "./src/lib/messagingRules.ts";

test("normaliza e-mails sem distinguir maiúsculas", () => {
  assert.equal(
    normalizeAddress("email", " Pessoa@Example.com "),
    "pessoa@example.com"
  );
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

test("respeita horário comercial em Africa/Maputo (Seg-Sex 08:00-19:00, Sáb 09:30-13:00, Dom fechado)", () => {
  // Friday 10:00 UTC == 12:00 CAT (Africa/Maputo UTC+2) -> inside hours
  assert.equal(
    withinBusinessHours(new Date("2026-11-27T10:00:00Z"), "Africa/Maputo"),
    true
  );
  // Saturday 07:00 UTC == 09:00 CAT -> before 09:30 -> outside hours
  assert.equal(
    withinBusinessHours(new Date("2026-11-28T07:00:00Z"), "Africa/Maputo"),
    false
  );
  // Saturday 08:00 UTC == 10:00 CAT -> inside hours
  assert.equal(
    withinBusinessHours(new Date("2026-11-28T08:00:00Z"), "Africa/Maputo"),
    true
  );
  // Sunday 09:00 UTC == 11:00 CAT -> closed
  assert.equal(
    withinBusinessHours(new Date("2026-11-29T09:00:00Z"), "Africa/Maputo"),
    false
  );
});
