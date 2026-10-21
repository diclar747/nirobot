import test from "node:test";
import assert from "node:assert/strict";
import { alreadyOnTarget } from "../navigation.mjs";

const composer = (asset, extra = "") => `https://business.facebook.com/latest/composer/?asset_id=${asset}${extra}`;

test("el editor de otra página NO es el mismo destino aunque la ruta sea igual", () => {
  // Así quedaba la pestaña después de publicar en la página A: Business Suite agrega business_id por su cuenta.
  const onA = composer("184584456522418", "&business_id=344360196802869&ir_qe_exposed=1");
  assert.equal(alreadyOnTarget(onA, composer("422603238106392")), false);
  assert.equal(alreadyOnTarget(onA, "https://business.facebook.com/latest/settings/instagram_account?asset_id=184584456522418"), false);
});

test("la misma página con parámetros que agrega el sitio sí es el mismo destino", () => {
  const onA = composer("184584456522418", "&business_id=344360196802869&ir_qe_exposed=1");
  assert.equal(alreadyOnTarget(onA, composer("184584456522418")), true);
  assert.equal(alreadyOnTarget(onA.replace("/composer/?", "/composer?"), composer("184584456522418")), true);
});

test("fresh obliga a navegar aunque la dirección sea idéntica (un editor arranca limpio)", () => {
  const onA = composer("184584456522418");
  assert.equal(alreadyOnTarget(onA, onA), true);
  assert.equal(alreadyOnTarget(onA, onA, { fresh: true }), false);
  assert.equal(alreadyOnTarget(onA, onA, { fresh: true, sameThread: true }), false);
});

test("búsquedas distintas, grupos distintos y sitios distintos no se confunden", () => {
  assert.equal(alreadyOnTarget("https://www.facebook.com/search/groups/?q=ventas", "https://www.facebook.com/search/groups/?q=empleos"), false);
  assert.equal(alreadyOnTarget("https://www.facebook.com/groups/111", "https://www.facebook.com/groups/222"), false);
  assert.equal(alreadyOnTarget("https://www.facebook.com/groups/111/", "https://facebook.com/groups/111"), true);
  assert.equal(alreadyOnTarget("https://business.facebook.com/latest/composer", "https://www.facebook.com/latest/composer"), false);
});

test("pestaña en blanco, inicio de Facebook y chats de Messenger", () => {
  assert.equal(alreadyOnTarget("about:blank", composer("1")), false);
  assert.equal(alreadyOnTarget("no es una url", composer("1")), false);
  // Pedir el inicio estando en cualquier página de Facebook no saca de donde está.
  assert.equal(alreadyOnTarget("https://www.facebook.com/groups/111", "https://www.facebook.com/"), true);
  assert.equal(alreadyOnTarget("about:blank", "https://www.facebook.com/"), false);
  assert.equal(alreadyOnTarget("https://www.messenger.com/t/123", "https://www.facebook.com/messages/t/123", { sameThread: true }), true);
});
