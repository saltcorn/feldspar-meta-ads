// Connecting a client's own Meta business from the portal (connect.js): who may, what the server's
// consent flow is asked for, what the portal is shown (never a token), disconnecting, and the health
// service giving what a client's connection reaches to that client. The browser's part (Meta's dialog,
// the callback, the code exchange, writing the token) is the server's and tested in core; here the
// token is written into the row as the server writes it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fakeGraph, APP_ID, TOKEN } from "./fake-graph.mjs";
import { fakeDb } from "./fake-db.mjs";

const require = createRequire(import.meta.url);
const { Limiter } = require("../ratelimit.js");
const { sweep } = require("../connections.js");
const { actionsFor } = require("../actions.js");
const connect = require("../connect.js");
const { PORTAL_FILES, PORTAL_TRIGGERS, status } = require("../portal-project.js");

const NOW = Date.parse("2027-03-10T12:00:00Z");
const S = NOW / 1000;
const DAY = 86400;
const CONFIG_ID = "778899";
const ALL_SCOPES = ["ads_management", "ads_read", "business_management", "pages_show_list", "pages_read_engagement"];
const log = Object.assign(() => {}, { error: () => {} });

const ADMIN = { id: 1, email: "admin@agency.example", role_id: 1 };
const CLEO = { id: 501, email: "cleo@client.example", role_id: 80 };
const DAN = { id: 502, email: "dan@client.example", role_id: 80 };
const EVE = { id: 503, email: "eve@other.example", role_id: 80 };

/** The client's business, as its integration system user's token reaches it. */
const account = (id, more = {}) => ({ id: `act_${id}`, account_id: id, name: `Account ${id}`, account_status: 1, disable_reason: 0, currency: "EUR", timezone_name: "Europe/Copenhagen", amount_spent: "0", spend_cap: "0", ...more });
const clientsBusiness = [
  ["/debug_token", { data: { app_id: APP_ID, type: "SYSTEM_USER", is_valid: true, expires_at: 0, data_access_expires_at: S + 80 * DAY, scopes: ALL_SCOPES, user_id: "61559999" } }],
  ["/me/adaccounts", { data: [account("333"), account("444")] }],
  ["/me/accounts", { data: [{ id: "305", name: "Client shop page", tasks: ["ADVERTISE"] }] }],
  ["/me/businesses", { data: [] }],
  ["/act_333/adspixels", { data: [{ id: "4003", name: "Shop dataset" }] }],
  ["/adspixels", { data: [] }],
  ["/instagram_accounts", { data: [] }],
  ["/me?", { id: "61559999", name: "Agency app integration" }],
];

/** Two clients; Cleo may connect for the first, Dan is its person who may not, Eve is the other's. */
async function setup(t, { routes = clientsBusiness, config = {} } = {}) {
  const g = await fakeGraph(t, { routes });
  const db = fakeDb();
  const shop = await db.ma_clients.insert({ name: "Shop", currency: "EUR" });
  const other = await db.ma_clients.insert({ name: "Other", currency: "EUR" });
  await db.ma_client_users.insert({ member: CLEO.id, client: shop.id, email: CLEO.email, may_connect: true });
  await db.ma_client_users.insert({ member: DAN.id, client: shop.id, email: DAN.email });
  await db.ma_client_users.insert({ member: EVE.id, client: other.id, email: EVE.email, may_connect: true });
  const configuration = { graph_base_url: g.url, video_base_url: g.url, app_id: APP_ID, app_secret: "app-secret-for-tests", login_config_id: CONFIG_ID, ...config };
  const actions = actionsFor(configuration, { now: () => NOW });
  const begun = [];
  const oauth = { begin: async (request) => (begun.push(request), { url: `/_feldspar/oauth/consent/flow${begun.length}`, expires_in: 600 }) };
  const act = (name, user, payload) => actions[name].run({ db, user, payload, oauth });
  const extra = { limiter: new Limiter(), sleep: async () => {} };
  const context = { configuration, log, extra, seen: new Map() };
  return { g, db, shop, other, act, begun, context };
}

/** What the server does when the person comes back from Meta with a code: the token and `set`. */
async function serverStores(db, request, token = TOKEN) {
  const { table, id, fields, set } = request.store;
  await db[table].where({ id }).update({ [fields.access_token]: token, [fields.expires_at]: null, ...set });
}

test("a client's person who may connect begins Meta's login for their client: a pending connection, and no scope but the login configuration", async (t) => {
  const { db, shop, act, begun, g } = await setup(t);
  const out = await act("meta_ads_connect", CLEO, { client: shop.id, return_to: "/meta" });
  assert.equal(out.url, "/_feldspar/oauth/consent/flow1");

  const conn = db.data.ma_connections[0];
  assert.equal(out.connection, conn.id);
  assert.equal(conn.client, shop.id);
  assert.equal(conn.login, "pending");
  assert.equal(conn.enabled, false, "nothing checks it before the token comes");
  assert.equal(conn.token, null);
  assert.equal(conn.connected_by, CLEO.id);
  assert.equal(conn.connected_by_email, CLEO.email);
  assert.equal(conn.started_at, new Date(NOW).toISOString());
  assert.match(conn.name, /^Shop: Meta login 2027-03-10 12:00 [0-9a-f]{6}$/);

  const [request] = begun;
  assert.deepEqual(request, {
    authorization_url: "https://www.facebook.com/v27.0/dialog/oauth",
    token_url: `${g.url}/v27.0/oauth/access_token`,
    client_id: APP_ID,
    client_secret: "app-secret-for-tests",
    params: { config_id: CONFIG_ID },
    return_to: "/meta",
    store: { table: "ma_connections", id: conn.id, fields: { access_token: "token", expires_at: "expires_at" }, set: { login: "connected", enabled: true, discover: true } },
  });
  assert.ok(!("scope" in request), "Facebook Login for Business takes the configuration, not scopes");

  // Only a path in the application is come back to.
  await act("meta_ads_connect", CLEO, { client: shop.id, return_to: "https://evil.example/" });
  assert.equal(begun[1].return_to, "/meta");
});

test("connecting is refused to anyone signed out, outside the client, or not let to connect, and before it is set up", async (t) => {
  const { db, shop, other, act, begun } = await setup(t);
  await assert.rejects(act("meta_ads_connect", null, { client: shop.id }), /Sign in first/);
  await assert.rejects(act("meta_ads_connect", EVE, { client: shop.id }), /Only the client's own people/);
  await assert.rejects(act("meta_ads_connect", DAN, { client: shop.id }), /people the agency lets connect it/);
  await assert.rejects(act("meta_ads_connect", CLEO, { client: 999 }), /Only the client's own people/, "a client that does not exist reads as one that is not theirs");
  await assert.rejects(act("meta_ads_connect", CLEO, {}), /Say which client/);
  // Connecting one of another client's connections again.
  const theirs = await db.ma_connections.insert({ name: "other's", client: other.id, login: "connected" });
  await assert.rejects(act("meta_ads_connect", CLEO, { client: shop.id, connection: theirs.id }), /Shop has no connection/);
  // An agency connection has no client: never the client's to connect again.
  const agency = await db.ma_connections.insert({ name: "agency", token: TOKEN });
  await assert.rejects(act("meta_ads_connect", CLEO, { client: shop.id, connection: agency.id }), /Shop has no connection/);
  assert.equal(begun.length, 0);
  assert.equal(db.data.ma_connections.length, 2, "nothing was written for a refusal");

  // An admin may connect for any client.
  await act("meta_ads_connect", ADMIN, { client: other.id });
  assert.equal(begun.length, 1);

  // Without the login configuration, nobody can.
  const unset = await setup(t, { config: { login_config_id: "" } });
  await assert.rejects(unset.act("meta_ads_connect", CLEO, { client: unset.shop.id }), /an admin sets Facebook Login for Business configuration/);
  // Nor on a server without consent flows for modules.
  const s = await setup(t);
  const actions = actionsFor(s.context.configuration, { now: () => NOW });
  await assert.rejects(actions.meta_ads_connect.run({ db: s.db, user: CLEO, payload: { client: s.shop.id } }), /cannot run a consent flow/);
});

test("the token the server writes is checked by the health service, and what it reaches becomes the client's", async (t) => {
  const { db, shop, act, begun, context } = await setup(t);
  await act("meta_ads_connect", CLEO, { client: shop.id });
  // Before the person comes back, the service leaves the row alone.
  await sweep(db, context, NOW);
  assert.equal(db.data.ma_connections[0].checked_at, null);

  await serverStores(db, begun[0]);
  await sweep(db, context, NOW + 1000);
  const conn = db.data.ma_connections[0];
  assert.equal(conn.login, "connected");
  assert.equal(conn.enabled, true);
  assert.equal(conn.kind, "system user");
  assert.equal(conn.problem, null);
  assert.ok(conn.checked_at && conn.discovered_at);
  // Everything it reaches is the client's at once: the person chose them in Meta's dialog.
  assert.deepEqual(db.data.ma_accounts.map((a) => [a.meta_id, a.client, a.connection]), [["333", shop.id, conn.id], ["444", shop.id, conn.id]]);
  assert.deepEqual(db.data.ma_assets.map((a) => [a.kind, a.meta_id, a.client]).sort(), [["dataset", "4003", shop.id], ["page", "305", shop.id]]);
});

test("a client's connection never takes an account of another client's: it stays, and the agency is told", async (t) => {
  const { db, shop, other, act, begun, context } = await setup(t);
  // The agency gave 444 to the other client; 333 was found by the agency, without a client.
  const agency = await db.ma_connections.insert({ name: "agency", token: "EAAagency", enabled: false });
  await db.ma_accounts.insert({ meta_id: "444", name: "Theirs", client: other.id, connection: agency.id, reachable: true });
  await db.ma_accounts.insert({ meta_id: "333", name: "Loose", client: null, connection: agency.id, reachable: true });

  await act("meta_ads_connect", CLEO, { client: shop.id });
  await serverStores(db, begun[0]);
  await sweep(db, context, NOW);
  const conn = db.data.ma_connections.find((c) => c.client === shop.id);

  const theirs = db.data.ma_accounts.find((a) => a.meta_id === "444");
  assert.equal(theirs.client, other.id, "not moved");
  assert.equal(theirs.connection, agency.id);
  const alert = db.data.ma_alerts.find((a) => a.kind === "asset_conflict");
  assert.ok(alert);
  assert.equal(alert.client, null, "for the agency: it names the other client");
  assert.match(alert.message, /Ad account Account 444 belongs to Other, and Shop's connection .* reaches it too: it stays with Other/);

  // One without a client is given to the client that chose it, and to its connection: the agency's
  // is disabled, so it reaches nothing.
  const loose = db.data.ma_accounts.find((a) => a.meta_id === "333");
  assert.equal(loose.client, shop.id);
  assert.equal(loose.connection, conn.id);
});

test("a client's own connection takes its client's rows from the agency's connection, and gives them back when disconnected", async (t) => {
  const { db, shop, act, begun, context } = await setup(t);
  // The agency is a partner of the same business, and found the accounts first.
  const agency = await db.ma_connections.insert({ name: "agency", token: "EAAagency" });
  await sweep(db, context, NOW);
  assert.ok(db.data.ma_accounts.every((a) => a.connection === agency.id && a.client === null));

  await act("meta_ads_connect", CLEO, { client: shop.id });
  await serverStores(db, begun[0]);
  await sweep(db, context, NOW + 1000);
  const mine = db.data.ma_connections.find((c) => c.client === shop.id);
  assert.ok(db.data.ma_accounts.every((a) => a.connection === mine.id && a.client === shop.id));
  // The agency's daily check leaves them with the client's connection.
  await db.ma_connections.where({ id: agency.id }).update({ discover: true });
  await sweep(db, context, NOW + 2000);
  assert.ok(db.data.ma_accounts.every((a) => a.connection === mine.id));

  // Disconnected: the agency's connection reaches them again at its next check. The client stays.
  await act("meta_ads_disconnect", CLEO, { connection: mine.id });
  await db.ma_connections.where({ id: agency.id }).update({ discover: true });
  await sweep(db, context, NOW + 3000);
  assert.ok(db.data.ma_accounts.every((a) => a.connection === agency.id && a.client === shop.id));
});

test("the portal is shown the client's own connections and what they reach, never a token, nor another client's", async (t) => {
  const { db, shop, other, act, begun, context } = await setup(t);
  await db.ma_connections.insert({ name: "agency", token: "EAAagency" });
  await act("meta_ads_connect", CLEO, { client: shop.id });
  await serverStores(db, begun[0]);
  await sweep(db, context, NOW);

  const seen = await act("meta_ads_connections", DAN, { client: shop.id });
  assert.deepEqual(seen.client, { id: shop.id, name: "Shop" });
  assert.equal(seen.may_connect, false, "Dan may look, not connect");
  assert.equal(seen.connections.length, 1, "not the agency's connection");
  const [c] = seen.connections;
  assert.equal(c.state, "connected");
  assert.equal(c.meta_user_name, "Agency app integration");
  assert.equal(c.connected_by_email, CLEO.email);
  assert.deepEqual(c.accounts.map((a) => a.meta_id), ["333", "444"]);
  assert.equal(c.assets.length, 2);
  assert.ok(!JSON.stringify(seen).includes(TOKEN), "never the token");
  assert.ok(!("token" in c));
  assert.equal((await act("meta_ads_connections", CLEO, { client: shop.id })).may_connect, true);

  await assert.rejects(act("meta_ads_connections", EVE, { client: shop.id }), /Only the client's own people/);
  assert.deepEqual((await act("meta_ads_connections", EVE, { client: other.id })).connections, []);
});

test("a person who never came back from Meta: shown as waiting for ten minutes, removed by the service after an hour", async (t) => {
  const { db, shop, act, context } = await setup(t);
  await act("meta_ads_connect", CLEO, { client: shop.id });
  const list = async (now) => (await connect.list(db, CLEO, { client: shop.id }, now)).connections;
  assert.deepEqual((await list(NOW + 60 * 1000)).map((c) => c.state), ["connecting"]);
  assert.deepEqual(await list(NOW + 11 * 60 * 1000), []);

  await sweep(db, context, NOW + 30 * 60 * 1000);
  assert.equal(db.data.ma_connections.length, 1, "kept for the hour");
  await sweep(db, context, NOW + connect.PENDING_MS + 1000);
  assert.equal(db.data.ma_connections.length, 0);
});

test("connecting again keeps the connection; disconnecting forgets its token and tells the agency", async (t) => {
  const { db, shop, act, begun, context } = await setup(t);
  await act("meta_ads_connect", CLEO, { client: shop.id });
  await serverStores(db, begun[0]);
  await sweep(db, context, NOW);
  const id = db.data.ma_connections[0].id;

  await assert.rejects(act("meta_ads_disconnect", DAN, { connection: id }), /people the agency lets connect it/);
  await assert.rejects(act("meta_ads_disconnect", EVE, { connection: id }), /Only the client's own people/);
  const agency = await db.ma_connections.insert({ name: "agency", token: "EAAagency" });
  await assert.rejects(act("meta_ads_disconnect", CLEO, { connection: agency.id }), /no client connection/);

  assert.deepEqual(await act("meta_ads_disconnect", CLEO, { connection: id }), { connection: id, state: "disconnected" });
  const conn = db.data.ma_connections.find((c) => c.id === id);
  assert.equal(conn.token, null);
  assert.equal(conn.enabled, false);
  assert.equal(conn.login, "disconnected");
  assert.match(conn.problem, /^disconnected by cleo@client\.example on 2027-03-10$/);
  const alert = db.data.ma_alerts.find((a) => a.kind === "disconnected");
  assert.equal(alert.client, shop.id);
  assert.equal(alert.connection, id);
  assert.equal((await act("meta_ads_connections", CLEO, { client: shop.id })).connections[0].state, "disconnected");

  // Connecting it again goes to the same row, which the new token turns back on.
  const again = await act("meta_ads_connect", CLEO, { client: shop.id, connection: id });
  assert.equal(again.connection, id);
  assert.equal(begun[1].store.id, id);
  assert.equal(db.data.ma_connections.filter((c) => c.client === shop.id).length, 1);
  await serverStores(db, begun[1], "EAAnewtoken");
  await sweep(db, context, NOW + 1000);
  const back = db.data.ma_connections.find((c) => c.id === id);
  assert.equal(back.login, "connected");
  assert.equal(back.enabled, true);
  assert.equal(back.problem, null);
});

test("the portal has a Meta page that runs the three actions through the application's triggers", async () => {
  assert.deepEqual(PORTAL_TRIGGERS, ["meta_ads_connections", "meta_ads_connect", "meta_ads_disconnect"]);
  const page = PORTAL_FILES["src/portal/Meta.tsx"];
  assert.ok(page);
  for (const method of ["runMetaAdsConnections", "runMetaAdsConnect", "runMetaAdsDisconnect"]) assert.ok(page.includes(`"${method}"`), method);
  assert.ok(page.includes("oauth_error"));
  assert.ok(page.includes("window.location.assign(answer.url)"));
  assert.ok(!/token/i.test(page), "the page has nothing to do with a token");
  const routes = PORTAL_FILES["src/routes.tsx"];
  assert.ok(routes.includes('import Meta from "./portal/Meta";'));
  assert.ok(routes.includes('{ path: "/meta", label: () => "Meta", element: <Meta /> }'));
  const s = await status({ list: async () => [] });
  assert.deepEqual(s.triggers, PORTAL_TRIGGERS);
});
