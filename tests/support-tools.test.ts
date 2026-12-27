import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSupportToolSelector } from "../src/modules/support/tool-selection.js";

const logger = pino({ level: "silent" });
const options = {
  OPENAI_API_KEY: "test-key",
  SUPPORT_OPENAI_MODEL: "test-model",
};

afterEach(() => vi.unstubAllGlobals());

describe("support tool selection", () => {
  it("accepts an allowed no-argument tool call and ignores generated answer text", async () => {
    const provider = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        output: [
          {
            type: "message",
            content: [
              { type: "output_text", text: "Your order was delivered." },
            ],
          },
          { type: "function_call", name: "get_order_status", arguments: "{}" },
        ],
      }),
    );
    vi.stubGlobal("fetch", provider);
    const select = createSupportToolSelector(options, logger);
    const question = "Where is my order?";
    expect(await select(question)).toBe("get_order_status");
    expect(provider).toHaveBeenCalledTimes(1);
    const [url, request] = provider.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(JSON.parse(String(request?.body))).toMatchObject({
      input: question,
      model: options.SUPPORT_OPENAI_MODEL,
      store: false,
      tool_choice: "required",
      parallel_tool_calls: false,
    });
  });

  it("falls back to local routing when a tool call includes arguments or the provider is unavailable", async () => {
    const provider = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          output: [
            {
              type: "function_call",
              name: "get_order_status",
              arguments: '{"order_id":"other-order"}',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", provider);
    const select = createSupportToolSelector(options, logger);
    expect(await select("Why hasn't my order arrived?")).toBe(
      "explain_order_delay",
    );
    expect(await select("Where is my order?")).toBe("get_order_status");
  });
});
