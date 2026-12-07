// **The module's actions** (TODO-meta-ads MA7.2, MA7.4, MA7.5, MA7.7): what a trigger runs, and what
// the agency's screens (MA11) will call.
//
// - Approve launch and Turn on launch are an admin's, as themselves: a trigger without a signed-in
//   admin (a schedule, a table event of the service's, another role) is refused. They name the
//   launch (`{ launch }`, or the row of `ma_launches` a trigger fired on); the service `launches`
//   then publishes it paused, or turns it on.
// - Pause, Resume, Set budget and Set end take a Meta id (`{ meta_id }`, or the row's `meta_id`)
//   of a campaign, ad set or ad, and write to Meta at once. They are for a person and for a
//   trigger of an application's own rules alike; Resume, Set budget and Set end are checked against
//   the client's limits, and every one is in the change log, as the user or the trigger that ran it.
//
// - Connections, Connect and Disconnect are a client's person's, from the portal (`connect.js`):
//   the client's connections and what they reach, connecting the client's own Meta business through
//   Meta's login (an answer of `{ url }` the portal sends the browser to), and forgetting one. An
//   admin may do the same for any client.
//
// They are a function of the module's settings (`actionsFor(configuration)`): an action's own
// `configuration` is its trigger's.

"use strict";

const { settingsOf } = require("./settings.js");
const publish = require("./publish.js");
const running = require("./running.js");
const connect = require("./connect.js");

const opt = (t) => ({ optional: t });

/** Who a change is for, in the change log: the user, or the trigger. */
const whoOf = ({ user, trigger }) => (user && (user.email || user.id) ? String(user.email || user.id) : trigger ? `the trigger ${trigger}` : "a trigger");

const body = (payload) => (payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {});
const launchOf = ({ payload, row }) => body(payload).launch ?? row?.id ?? null;
const metaIdOf = ({ payload, row }) => body(payload).meta_id ?? row?.meta_id ?? null;

/** The actions. `extra` goes to every connection (tests: `fetch`, `limiter`, `sleep`, `now`). */
function actionsFor(configuration, extra = {}) {
  const now = () => (extra.now ? extra.now() : Date.now());
  const settings = () => settingsOf(configuration || {});
  return {
    meta_ads_approve: {
      description:
        "Approve a Meta ads launch as the signed-in admin, so the launches service makes it at Meta, paused. Refused when the module finds an error " +
        "in it or its brief's landing page is not published yet. A change to it afterwards sends it back to draft. Payload: { launch } (its id), " +
        "or run it from a trigger on Launches.",
      payload: { object: { launch: opt("json") } },
      returns: { object: { launch: "int", status: "string", approved_version: "string" } },
      run: async (args) => await publish.approve(args.db, settings(), launchOf(args), args.user, now()),
    },
    meta_ads_turn_on: {
      description:
        "Turn on a Meta ads launch made at Meta (published), as the signed-in admin: now, or at a time. The launches service checks the client's " +
        "limits again and sets its ads, ad sets and campaign running. Payload: { launch, at } (at: a time, empty for now).",
      payload: { object: { launch: opt("json"), at: opt("string") } },
      returns: { object: { launch: "int", turn_on_at: "string" } },
      run: async (args) => await publish.requestTurnOn(args.db, launchOf(args), args.user, body(args.payload).at ?? null, now()),
    },
    meta_ads_connections: {
      description:
        "The client's own Meta connections (made from the portal; not the agency's), each with its state, its problem and the ad accounts, pages, " +
        "Instagram accounts and datasets it reaches, and whether the signed-in person may connect. Never a token. For the client's people and admins. Payload: { client }.",
      payload: { object: { client: "int" } },
      returns: { object: { client: { object: { id: "int", name: "string" } }, may_connect: "bool", connections: { array: "json" } } },
      run: async (args) => await connect.list(args.db, args.user, args.payload, now()),
    },
    meta_ads_connect: {
      description:
        "Connect the client's own Meta business with Facebook Login for Business, as one of the client's people who may connect (or an admin): " +
        "answers { url }, where the portal sends the browser. The person picks the business and its ad accounts and pages at Meta and comes back to " +
        "return_to (with oauth_error=… when it failed); the health service then lists what the connection reaches and gives it to the client. " +
        "Payload: { client, connection, return_to } (connection: one of the client's to connect again).",
      payload: { object: { client: "int", connection: opt("int"), return_to: opt("string") } },
      returns: { object: { url: "string", connection: "int" } },
      run: async (args) => await connect.begin(args.db, settings(), args, now()),
    },
    meta_ads_disconnect: {
      description:
        "Forget the token of one of the client's own Meta connections, as one of the client's people who may connect (or an admin); what it reached " +
        "is no longer read or changed through it. The client also removes the agency's app in their Business settings to end it at Meta. Payload: { connection }.",
      payload: { object: { connection: "int" } },
      returns: { object: { connection: "int", state: "string" } },
      run: async (args) => await connect.disconnect(args.db, args, now()),
    },
    meta_ads_pause: {
      description: "Pause a Meta campaign, ad set or ad, by its Meta id. Logged in Changes at Meta. Payload: { meta_id }.",
      payload: { object: { meta_id: opt("string") } },
      returns: { object: { meta_id: "string", kind: "string", status: "string" } },
      run: async (args) => await running.pause(args.db, configuration, metaIdOf(args), whoOf(args), extra),
    },
    meta_ads_resume: {
      description:
        "Resume a paused Meta campaign, ad set or ad, by its Meta id, unless the budget it spends from is over the client's limits. " +
        "Logged in Changes at Meta. Payload: { meta_id }.",
      payload: { object: { meta_id: opt("string") } },
      returns: { object: { meta_id: "string", kind: "string", status: "string" } },
      run: async (args) => await running.resume(args.db, configuration, metaIdOf(args), whoOf(args), extra, now()),
    },
    meta_ads_set_budget: {
      description:
        "Change the daily or lifetime budget of a Meta campaign or ad set, by its Meta id, in cents, unless it is over the client's limits. " +
        "Answers a warning when it changes by more than 20%, which restarts Meta's learning. Payload: { meta_id, daily_budget } or { meta_id, lifetime_budget }.",
      payload: { object: { meta_id: opt("string"), daily_budget: opt("int"), lifetime_budget: opt("int") } },
      returns: { object: { meta_id: "string", kind: "string", before: "int", warning: opt("string"), daily_budget: opt("int"), lifetime_budget: opt("int") } },
      run: async (args) => await running.setBudget(args.db, configuration, metaIdOf(args), body(args.payload), whoOf(args), extra, now()),
    },
    meta_ads_set_end: {
      description:
        "Set when a Meta ad set stops, or every ad set of a campaign, by its Meta id, unless a lifetime budget then comes to more a day than the " +
        "client's limit. Payload: { meta_id, end_time }.",
      payload: { object: { meta_id: opt("string"), end_time: opt("string") } },
      returns: { object: { meta_id: "string", kind: "string", end_time: "string", adsets: { array: "string" } } },
      run: async (args) => await running.setEnd(args.db, configuration, metaIdOf(args), body(args.payload).end_time, whoOf(args), extra, now()),
    },
  };
}

module.exports = { actionsFor, whoOf };
