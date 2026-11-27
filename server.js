require("dotenv").config();

const express = require("express");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const cron = require("node-cron");
const mongoose = require("mongoose");

const { connectDB } = require("./db");
const User = require("./models/User");
const Chat = require("./models/Chat");
const Agent = require("./models/Agent");
const { askAI } = require("./services/ai");
const { createCheckout, verifyStripeEvent, handleStripeEvent } = require("./services/stripe");
const { runAgents } = require("./services/worker");

const app = express();
const PORT = Number(process.env.PORT || 10000);
app.disable("x-powered-by");

app.post("/stripe-webhook", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const event = verifyStripeEvent(req.body, req.get("stripe-signature"));
    await handleStripeEvent(event);
    res.json({ received: true });
  } catch (err) {
    console.error("Stripe webhook rejected:", err.message);
    res.status(400).json({ error: "Invalid Stripe webhook" });
  }
});

app.use(cors({
  origin: process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(",").map(value => value.trim())
    : true
}));
app.use(express.json({ limit: "1mb" }));

mongoose.connection.on("connected", () => console.log("MongoDB connected"));
mongoose.connection.on("error", err => console.error("MongoDB error:", err.message));
mongoose.connection.on("disconnected", () => console.warn("MongoDB disconnected"));

function auth(req, res, next) {
  if (!process.env.JWT_SECRET) return res.status(503).json({ error: "JWT_SECRET is not configured" });
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Authentication required" });
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded?.email) return res.status(401).json({ error: "Invalid session" });
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired session" });
  }
}

const freeAiHits = new Map();
function limitFreeAI(req, res, next) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || "unknown";
  const record = freeAiHits.get(key) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (now > record.resetAt) {
    record.count = 0;
    record.resetAt = now + 15 * 60 * 1000;
  }
  record.count += 1;
  freeAiHits.set(key, record);
  if (record.count > 20) return res.status(429).json({ error: "AI request limit reached. Try again later." });
  next();
}

app.get("/", (_req, res) => res.json({ name: "BB AI Core", status: "online" }));
app.get("/health", (_req, res) => res.json({
  status: "OK",
  db: mongoose.connection.readyState === 1 ? "connected" : "disconnected"
}));

app.post("/register", async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 12 || password.length > 200) {
    return res.status(400).json({ error: "Enter a valid email and a password of at least 12 characters" });
  }
  try {
    const hashed = await bcrypt.hash(password, 12);
    await User.create({ email, password: hashed, pro: false, usage: 0 });
    res.status(201).json({ message: "User created" });
  } catch (err) {
    res.status(err.code === 11000 ? 409 : 500).json({ error: err.code === 11000 ? "Account already exists" : "Registration failed" });
  }
});

app.post("/login", async (req, res) => {
  if (!process.env.JWT_SECRET) return res.status(503).json({ error: "JWT_SECRET is not configured" });
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  try {
    const user = await User.findOne({ email });
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ error: "Invalid email or password" });
    }
    res.json({ token: jwt.sign({ email }, process.env.JWT_SECRET, { expiresIn: "12h" }) });
  } catch {
    res.status(500).json({ error: "Login failed" });
  }
});

app.post("/ai", limitFreeAI, async (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text) return res.status(400).json({ error: "Text is required" });
  if (text.length > 12000) return res.status(413).json({ error: "Text is too long" });
  try {
    const reply = await askAI([{ role: "user", content: text }]);
    res.json({ reply });
  } catch (err) {
    res.status(503).json({ error: err.message });
  }
});

app.post("/ai-pro", auth, async (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text) return res.status(400).json({ error: "Text is required" });
  if (text.length > 12000) return res.status(413).json({ error: "Text is too long" });
  try {
    const user = await User.findOne({ email: req.user.email });
    if (!user) return res.status(404).json({ error: "User not found" });
    if (!user.pro && user.usage >= 20) return res.status(403).json({ error: "Upgrade to Pro" });

    let chat = await Chat.findOne({ userId: user.email });
    if (!chat) chat = new Chat({ userId: user.email, messages: [] });
    chat.messages.push({ role: "user", content: text });
    const reply = await askAI(chat.messages);
    chat.messages.push({ role: "assistant", content: reply });
    await chat.save();
    user.usage += 1;
    await user.save();
    res.json({ reply });
  } catch (err) {
    res.status(503).json({ error: err.message });
  }
});

app.post("/agent/create", auth, async (req, res) => {
  const type = typeof req.body?.type === "string" ? req.body.type : "";
  const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";
  if (!["business", "money", "general"].includes(type) || !prompt || prompt.length > 4000) {
    return res.status(400).json({ error: "Choose a valid agent type and provide a prompt" });
  }
  try {
    await Agent.create({ userId: req.user.email, type, prompt });
    res.status(201).json({ message: "Agent created" });
  } catch {
    res.status(500).json({ error: "Unable to create agent" });
  }
});

app.post("/create-subscription", auth, async (req, res) => {
  try {
    const session = await createCheckout(req.user.email);
    res.json({ url: session.url });
  } catch (err) {
    res.status(503).json({ error: err.message });
  }
});

if (process.env.ENABLE_AGENT_CRON === "true") {
  let agentRunActive = false;
  cron.schedule("* * * * *", async () => {
    if (agentRunActive) return;
    agentRunActive = true;
    try {
      await runAgents();
    } catch (err) {
      console.error("Agent run failed:", err.message);
    } finally {
      agentRunActive = false;
    }
  });
} else {
  console.log("Scheduled agent execution is disabled");
}

const startServer = async () => {
  try {
    await connectDB();
    app.listen(PORT, "0.0.0.0", () => console.log("BB AI Core listening on " + PORT));
  } catch (err) {
    console.error("Database connection failed:", err.message);
    setTimeout(startServer, 5000);
  }
};

startServer();
