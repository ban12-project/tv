import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

const workersAI = createOpenAICompatible({
  name: "workers-ai",
  baseURL: `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/v1`,
  apiKey: process.env.CF_AIG_TOKEN,
  includeUsage: true,
});

// Keep this project's official OpenAI key separate from legacy router credentials.
export function getTextModel() {
  const apiKey = process.env.TV_OPENAI_API_KEY?.trim();
  if (!apiKey) return undefined;
  return createOpenAI({
    baseURL: "https://api.openai.com/v1",
    apiKey,
  }).responses("gpt-6.1-terra");
}

export const textProviderOptions = {
  openai: { store: false, reasoningEffort: "none" },
} as const;

export { workersAI };
