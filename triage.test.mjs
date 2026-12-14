import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTriageServer } from "./server.mjs";

async function withServer(options, fn) {
  const server = createTriageServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function postTriage(baseUrl, rawBody) {
  const body = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody);
  const res = await fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return { status: res.status, data: await res.json() };
}

describe("POST /api/triage", () => {
  it("отклоняет пустой, пробельный, нестроковый ввод и битый JSON (HTTP 400)", async () => {
    await withServer({}, async (baseUrl) => {
      for (const payload of [{ text: "" }, { text: "   \n\t " }, { text: 123 }, {}, null]) {
        const { status, data } = await postTriage(baseUrl, payload);
        assert.equal(status, 400);
        assert.equal(data.status, "invalid_input");
        assert.equal(typeof data.error, "string");
      }

      const broken = await postTriage(baseUrl, "{broken-json");
      assert.equal(broken.status, 400);
      assert.equal(broken.data.status, "invalid_input");
      assert.equal(typeof broken.data.error, "string");
    });
  });

  it("корректно разбирает валидную заявку и возвращает тему и черновик", async () => {
    await withServer({}, async (baseUrl) => {
      const delivery = await postTriage(baseUrl, { text: "Подскажите сроки доставки" });
      assert.equal(delivery.status, 200);
      assert.equal(delivery.data.status, "ready");
      assert.equal(delivery.data.topic, "delivery");
      assert.ok(typeof delivery.data.draft === "string" && delivery.data.draft.trim().length > 0);

      const pricing = await postTriage(baseUrl, { text: "Какая стоимость заказа?" });
      assert.equal(pricing.status, 200);
      assert.equal(pricing.data.status, "ready");
      assert.equal(pricing.data.topic, "pricing");
    });
  });

  it("переводит заявку в manual_review при таймауте имитатора AI (<= 300 мс)", async () => {
    await withServer({}, async (baseUrl) => {
      const startedAt = Date.now();
      const { status, data } = await postTriage(baseUrl, { text: "Запрос [timeout]" });
      const elapsed = Date.now() - startedAt;

      assert.equal(status, 200);
      assert.deepEqual(data, {
        status: "manual_review",
        topic: null,
        draft: null,
        reason: "timeout",
      });
      assert.ok(elapsed < 1000, `Ожидали отсечку по таймауту ~300 мс, но заняло ${elapsed} мс`);
    });
  });

  it("переводит заявку в manual_review при ошибке, битом JSON, неизвестной теме и пустом черновике", async () => {
    await withServer({}, async (baseUrl) => {
      const cases = [
        { text: "Запрос [error]", expectedReason: "ai_error" },
        { text: "Запрос [bad-json]", expectedReason: "invalid_json" },
        { text: "Запрос [bad-topic]", expectedReason: "invalid_topic" },
        { text: "Запрос [empty-draft]", expectedReason: "empty_draft" },
      ];

      for (const { text, expectedReason } of cases) {
        const { status, data } = await postTriage(baseUrl, { text });
        assert.equal(status, 200);
        assert.equal(data.status, "manual_review");
        assert.equal(data.topic, null);
        assert.equal(data.draft, null);
        assert.equal(data.reason, expectedReason);
      }
    });
  });

  it("отклоняет неизвестные темы ('unknown', 'неизвестно', '') от AI и переводит в manual_review", async () => {
    for (const badTopic of ["unknown", "неизвестно", ""]) {
      await withServer(
        {
          classifyFn: async () => JSON.stringify({ topic: badTopic, draft: "Некий черновик" }),
        },
        async (baseUrl) => {
          const { status, data } = await postTriage(baseUrl, { text: "Обычный запрос" });
          assert.equal(status, 200);
          assert.deepEqual(data, {
            status: "manual_review",
            topic: null,
            draft: null,
            reason: "invalid_topic",
          });
        },
      );
    }
  });
});
