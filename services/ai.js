const fetch = (...args) => import("node-fetch").then(({ default: fetch }) => fetch(...args));

const askAI = async (messages) => {
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not configured");
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      messages
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "AI provider request failed");
  const reply = data?.choices?.[0]?.message?.content;
  if (typeof reply !== "string") throw new Error("Unexpected AI provider response");
  return reply;
};

module.exports = { askAI };
