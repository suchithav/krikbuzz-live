const WebSocket = require("ws");

const BASE_URL = (process.env.BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
const WS_URL = BASE_URL.replace(/^http/i, "ws") + "/ws";
const WAIT_BALL_TIMEOUT_MS = Number(process.env.WAIT_BALL_TIMEOUT_MS || 20000);
const WS_CLIENT_COUNT = Number(process.env.WS_CLIENT_COUNT || 50);

async function request(path, options) {
  const opts = options || {};
  const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
  const res = await fetch(BASE_URL + path, {
    method: opts.method || "GET",
    headers: headers,
    body: opts.body,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    data = text;
  }
  return { status: res.status, data: data };
}

function connectClient(sinceSeq) {
  return new Promise(function (resolve, reject) {
    const query = typeof sinceSeq === "number" ? "?sinceSeq=" + sinceSeq : "";
    const ws = new WebSocket(WS_URL + query);
    const timer = setTimeout(function () {
      ws.terminate();
      reject(new Error("WS connect timeout"));
    }, WAIT_BALL_TIMEOUT_MS);

    ws.on("open", function () {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.on("error", function (err) {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitBall(ws, targetSeq, timeoutMs) {
  const limit = timeoutMs || WAIT_BALL_TIMEOUT_MS;
  return new Promise(function (resolve, reject) {
    const timer = setTimeout(function () {
      cleanup();
      reject(new Error("waitBall timeout waiting for seq >= " + targetSeq));
    }, limit);

    function onMessage(raw) {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (e) {
        return;
      }
      const seq =
        (msg && msg.seq) ??
        (msg && msg.payload && msg.payload.seq) ??
        (msg && msg.data && msg.data.seq) ??
        (msg && msg.ball && msg.ball.seq) ??
        null;

      if (typeof seq === "number" && seq >= targetSeq) {
        cleanup();
        resolve(msg);
      }
    }

    function onClose() {
      cleanup();
      reject(new Error("WS closed before receiving ball"));
    }

    function cleanup() {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("close", onClose);
    }

    ws.on("message", onMessage);
    ws.on("close", onClose);
  });
}

async function main() {
  console.log("Verifying against: " + BASE_URL);

  const health = await request("/api/health");
  if (health.status !== 200) {
    console.log("FAIL: health");
    process.exit(1);
  }
  console.log("PASS: health");

  const email = "verify_" + Date.now() + "@example.com";
  const signup = await request("/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({
      name: "Verifier",
      email: email,
      password: "Password123!",
    }),
  });
  const token =
    (signup.data && signup.data.token) ||
    (signup.data && signup.data.accessToken) ||
    (signup.data && signup.data.data && signup.data.data.token);

  if (![200, 201].includes(signup.status) || !token) {
    console.log("FAIL: signup", signup.status, signup.data);
    process.exit(1);
  }
  console.log("PASS: signup");

  let baseSeq = 0;
  try {
    const stateRes = await request("/api/matches/demo");
    if (stateRes.status === 200 && typeof (stateRes.data && stateRes.data.seq) === "number") {
      baseSeq = stateRes.data.seq;
    }
  } catch (e) {}

  const sockets = [];
  for (let i = 0; i < WS_CLIENT_COUNT; i += 1) {
    const ws = await connectClient(baseSeq);
    sockets.push(ws);
    if (i % 10 === 9) {
      await new Promise(function (r) { setTimeout(r, 150); });
    }
  }

  let targetSeq = baseSeq + 1;
  try {
    const tick = await request("/api/matches/demo/simulate", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
      body: JSON.stringify({}),
    });
    if (typeof (tick.data && tick.data.seq) === "number") {
      targetSeq = tick.data.seq;
    }
  } catch (e) {}

  try {
    await Promise.all(
      sockets.map(function (ws) {
        return waitBall(ws, targetSeq, WAIT_BALL_TIMEOUT_MS);
      })
    );
    console.log("PASS: " + WS_CLIENT_COUNT + " WS clients sync");
  } catch (err) {
    console.log("FAIL: " + WS_CLIENT_COUNT + " WS clients sync", err.message);
    sockets.forEach(function (ws) { ws.terminate(); });
    process.exit(1);
  } finally {
    sockets.forEach(function (ws) { ws.close(); });
  }

  const mod = await request("/api/matches/demo/chat", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ text: "idiot stupid toxic spam" }),
  });
  if (mod.status !== 422) {
    console.log("FAIL: chat 422 moderation", mod.status, mod.data);
    process.exit(1);
  }
  console.log("PASS: chat 422 moderation");

  console.log("ALL CHECKS PASSED!");
}

main().catch(function (err) {
  console.error("FAIL:", err);
  process.exit(1);
});