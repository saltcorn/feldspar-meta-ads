// **Connecting from the client portal** (Facebook Login for Business).
//
// A client's person connects their own business's ad accounts, pages and datasets from the portal,
// with no token pasted and no role on the agency's Meta app:
//
// 1. `meta_ads_connect` (an action, run from the portal through a trigger) checks that the person
//    may connect for the client (`ma_client_users.may_connect`), writes a pending `ma_connections`
//    row for the client, and asks the server for a consent flow (`oauth.begin`). It answers `{ url }`,
//    where the portal sends the browser.
// 2. The server does the rest of the browser's part: Meta's dialog, where the person picks their
//    business and its assets (the login configuration in the settings asks for a system user
//    token), the server's one OAuth callback, the code exchanged with the app secret, and the token
//    written into the row's Secret field `token`, with `enabled` and `discover` set. The module never
//    sees the code, and the portal never sees the token. The browser comes back to the portal, with
//    `oauth_error` when it failed.
// 3. The service `health` hears the row change, checks the token (`connections.js`), and lists
//    what it reaches. A connection with a client gives what it finds to that client.
//
// `meta_ads_connections` answers the client's connections and what they reach, without tokens,
// so the portal needs no read rule on `ma_connections`. `meta_ads_disconnect` forgets a
// connection's token. A row whose person never came back from Meta is removed by the service.

"use strict";

const crypto = require("node:crypto");
const alerts = require("./alerts.js");

const ADMIN_ROLE = 1;

/** How long a connection waits for its person to come back from Meta. The server's flow lasts ten
 * minutes; after this the row is removed. */
const PENDING_MS = 60 * 60 * 1000;

/** How long the server's consent flow waits for the person: after this a pending row is not shown. */
const FLOW_MS = 10 * 60 * 1000;

const ROWS = 1000;

const iso = (ms) => new Date(ms).toISOString();
const body = (payload) => (payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {});
const isAdmin = (user) => !!user && Number(user.role_id ?? user.role) === ADMIN_ROLE;

/** A whole number from the payload, or an error naming it. */
function idOf(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Say which ${name}: its id`);
  return n;
}

/**
 * Who is asking, for a client: `{ user, client, member }`, or an error. An admin may act for any
 * client; anyone else must be one of the client's people, and with `may` (a column of
 * `ma_client_users`) true when it is given.
 */
async function personFor(db, user, clientId, may = null) {
  if (!user || user.id === null || user.id === undefined || user.id === "") throw new Error("Sign in first");
  const client = await db.ma_clients.where({ id: clientId }).first();
  if (isAdmin(user)) {
    if (!client) throw new Error(`There is no client ${clientId}`);
    return { client, member: null };
  }
  // The same answer for a client that does not exist and one that is not theirs.
  const member = client ? await db.ma_client_users.where({ member: user.id, client: client.id }).first() : null;
  if (!member) throw new Error("Only the client's own people connect its Meta business");
  if (may && member[may] !== true) throw new Error(`${client.name}'s Meta business is connected by the people the agency lets connect it`);
  return { client, member };
}

const emailOf = (user, member) => String(member?.email || user.email || user.id);

/** A connection as the portal sees it: never its token. */
function shown(conn, accounts, assets) {
  return {
    id: conn.id,
    name: conn.name,
    state: conn.login === "pending" ? "connecting" : conn.enabled === true && conn.token ? "connected" : "disconnected",
    kind: conn.kind ?? null,
    meta_user_name: conn.meta_user_name ?? null,
    scopes: Array.isArray(conn.scopes) ? conn.scopes : [],
    expires_at: conn.expires_at ?? null,
    checked_at: conn.checked_at ?? null,
    discovered_at: conn.discovered_at ?? null,
    problem: conn.problem ?? null,
    connected_by_email: conn.connected_by_email ?? null,
    accounts: accounts.map((a) => ({ meta_id: a.meta_id, name: a.name ?? null, status: a.status ?? null, problem: a.problem ?? null, reachable: a.reachable !== false })),
    assets: assets.map((a) => ({ kind: a.kind, meta_id: a.meta_id, name: a.name ?? null, reachable: a.reachable !== false })),
  };
}

/**
 * `meta_ads_connections`: the client's own connections (not the agency's), with what each
 * reaches, and whether this person may connect. Payload `{ client }`.
 */
async function list(db, user, payload, now = Date.now()) {
  const { client, member } = await personFor(db, user, idOf(body(payload).client, "client"));
  const out = [];
  for (const conn of await db.ma_connections.where({ client: client.id }).orderBy("id").limit(ROWS).rows()) {
    // A person who did not come back from Meta: its flow has ended, and the service removes it.
    if (conn.login === "pending" && now - Date.parse(conn.started_at || 0) > FLOW_MS) continue;
    const accounts = await db.ma_accounts.where({ connection: conn.id, client: client.id }).orderBy("name").limit(ROWS).rows();
    const assets = await db.ma_assets.where({ connection: conn.id, client: client.id }).orderBy("name").limit(ROWS).rows();
    out.push(shown(conn, accounts, assets));
  }
  return { client: { id: client.id, name: client.name }, may_connect: member ? member.may_connect === true : true, connections: out };
}

/** The settings a login needs, or an error saying which an admin must set. */
function loginSettings(settings) {
  const missing = [
    ["app_id", "Meta app id"],
    ["app_secret", "Meta app secret"],
    ["login_config_id", "Facebook Login for Business configuration"],
  ].filter(([k]) => !settings[k]);
  if (missing.length) throw new Error(`Connecting with Meta is not set up: an admin sets ${missing.map(([, l]) => l).join(", ")} in the Meta ads module's settings`);
  return settings;
}

/** A path in the application to come back to: the portal's own, or `/meta`. */
function returnTo(value) {
  const v = typeof value === "string" ? value.trim() : "";
  return v.startsWith("/") && !v.startsWith("//") && !v.startsWith("/\\") ? v : "/meta";
}

/**
 * What `oauth.begin` is asked for a connection: Meta's dialog with the login configuration in place
 * of scopes, and where the token goes. `set` turns the connection on, so the health service checks
 * it and lists what it reaches as soon as the token is written.
 */
function consentRequest(settings, connectionId, return_to) {
  return {
    authorization_url: `https://www.facebook.com/${settings.api_version}/dialog/oauth`,
    token_url: `${settings.graph_base_url}/${settings.api_version}/oauth/access_token`,
    client_id: settings.app_id,
    client_secret: settings.app_secret,
    params: { config_id: settings.login_config_id },
    return_to,
    store: {
      table: "ma_connections",
      id: connectionId,
      fields: { access_token: "token", expires_at: "expires_at" },
      set: { login: "connected", enabled: true, discover: true },
    },
  };
}

/**
 * `meta_ads_connect`: begin connecting the client's Meta business, or connecting one of its
 * connections again (`connection`). Payload `{ client, connection?, return_to? }`; answers `{ url }`.
 */
async function begin(db, settings, args, now = Date.now()) {
  const p = body(args.payload);
  const { client, member } = await personFor(db, args.user, idOf(p.client, "client"), "may_connect");
  loginSettings(settings);
  if (!args.oauth || typeof args.oauth.begin !== "function") {
    throw new Error("This Feldspar cannot run a consent flow for a module: update it to connect with Meta");
  }
  const who = { connected_by: args.user.id, connected_by_email: emailOf(args.user, member), started_at: iso(now) };
  let id;
  if (p.connection !== undefined && p.connection !== null && p.connection !== "") {
    const conn = await db.ma_connections.where({ id: idOf(p.connection, "connection") }).first();
    if (!conn || conn.client !== client.id) throw new Error(`${client.name} has no connection ${p.connection}`);
    await db.ma_connections.where({ id: conn.id }).update(who);
    id = conn.id;
  } else {
    const name = `${client.name}: Meta login ${iso(now).slice(0, 16).replace("T", " ")} ${crypto.randomBytes(3).toString("hex")}`;
    const row = await db.ma_connections.insert({ name, client: client.id, login: "pending", enabled: false, discover: false, ...who });
    id = row.id;
  }
  const answer = await args.oauth.begin(consentRequest(settings, id, returnTo(p.return_to)));
  return { url: answer.url, connection: id };
}

/**
 * `meta_ads_disconnect`: forget a client connection's token and stop using it. The client removes
 * the agency's app from their own Business settings to end it at Meta as well. Payload
 * `{ connection }`.
 */
async function disconnect(db, args, now = Date.now()) {
  const id = idOf(body(args.payload).connection, "connection");
  const conn = await db.ma_connections.where({ id }).first();
  // The agency's own connections have no client: only an admin changes them, on the screen.
  if (!conn || conn.client === null || conn.client === undefined) throw new Error(`There is no client connection ${id}`);
  const { client, member } = await personFor(db, args.user, conn.client, "may_connect");
  const by = emailOf(args.user, member);
  const problem = `disconnected by ${by} on ${iso(now).slice(0, 10)}`;
  await db.ma_connections.where({ id: conn.id }).update({ token: null, enabled: false, login: "disconnected", problem });
  // For the agency, which sees what the client's accounts no longer have.
  await alerts.raise(db, { kind: "disconnected", object: conn.name, message: `Connection ${conn.name} of ${client.name}: ${problem}`, client: client.id, connection: conn.id }, now);
  return { connection: conn.id, state: "disconnected" };
}

/** Remove the connections whose person never came back from Meta. Run by the health service. */
async function forgetAbandoned(db, now = Date.now()) {
  let removed = 0;
  for (const conn of await db.ma_connections.where({ login: "pending" }).limit(ROWS).rows()) {
    const started = conn.started_at ? Date.parse(conn.started_at) : 0;
    if (conn.token || now - started < PENDING_MS) continue;
    await db.ma_connections.where({ id: conn.id }).delete();
    removed += 1;
  }
  return removed;
}

module.exports = { PENDING_MS, begin, consentRequest, disconnect, forgetAbandoned, list };
