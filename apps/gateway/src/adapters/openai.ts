import { isJsonObject } from "@llm-router/spin-support/json";
import { joinPath, type Adapter } from "./types.ts";

// The common format is this protocol, so requests and answers pass through; only the model name
// is the tier's own.
export const openai: Adapter = {
  request(body, tier, key) {
    return {
      path: joinPath(tier.base_path, "chat/completions"),
      headers: key === undefined ? {} : { authorization: `Bearer ${key}` },
      body: JSON.stringify({ ...body, model: tier.model }),
      dropped: [],
    };
  },

  complete(text) {
    return isJsonObject(text) ? text : undefined;
  },
};
