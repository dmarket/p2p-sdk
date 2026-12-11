import assert from "node:assert/strict";
import { test } from "node:test";

import { PartDigester } from "./digest.js";

test("equal parts give an equal digest and any change gives a different one", () => {
  const d = new PartDigester();
  const a = d.digest("token", "token-1|proxy-1");
  assert.equal(d.digest("token", "token-1|proxy-1"), a);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(d.digest("token", "token-2|proxy-1"), a);
  assert.notEqual(d.digest("token", "token-1|proxy-2"), a);
  assert.notEqual(d.digest("key", "token-1|proxy-1"), a, "the part kind is part of the digest");
});

test("two digesters, as two processes, digest one part differently", () => {
  assert.notEqual(new PartDigester().digest("key", "k"), new PartDigester().digest("key", "k"));
});

test("the digest does not contain its input", () => {
  const secret = "SECRET-TOKEN-VALUE";
  const out = new PartDigester().digest("token", secret);
  assert.ok(!out.includes(secret));
});
