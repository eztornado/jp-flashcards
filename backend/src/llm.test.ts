import test from "node:test";
import assert from "node:assert/strict";
import { resolveActiveProvider } from "./llm.js";

test("sin override manda la prioridad llama.cpp > Ollama > zAI", () => {
  assert.equal(
    resolveActiveProvider({
      LLAMACPP_HOST: "http://a:8080",
      OLLAMA_HOST: "http://b:11434",
      ZAI_API_KEY: "k",
    }),
    "llama.cpp",
  );
  assert.equal(
    resolveActiveProvider({ OLLAMA_HOST: "http://b:11434", ZAI_API_KEY: "k" }),
    "Ollama",
  );
  assert.equal(resolveActiveProvider({ ZAI_API_KEY: "k" }), "zAI");
  assert.equal(resolveActiveProvider({}), null);
});

test("LLM_PROVIDER fuerza el proveedor aunque haya otros configurados", () => {
  const env = {
    LLM_PROVIDER: "zai",
    LLAMACPP_HOST: "http://a:8080",
    OLLAMA_HOST: "http://b:11434",
    ZAI_API_KEY: "k",
  };
  assert.equal(resolveActiveProvider(env), "zAI");
  assert.equal(
    resolveActiveProvider({ ...env, LLM_PROVIDER: "ollama" }),
    "Ollama",
  );
  assert.equal(
    resolveActiveProvider({ ...env, LLM_PROVIDER: "llama.cpp" }),
    "llama.cpp",
  );
  assert.equal(
    resolveActiveProvider({ ...env, LLM_PROVIDER: "LLAMACPP" }),
    "llama.cpp",
  );
});

test("LLM_PROVIDER sin configuración del proveedor se ignora (con aviso)", () => {
  // zAI forzado sin ZAI_API_KEY: cae a la prioridad por defecto (llama.cpp)
  assert.equal(
    resolveActiveProvider({
      LLM_PROVIDER: "zai",
      LLAMACPP_HOST: "http://a:8080",
      OLLAMA_HOST: "http://b:11434",
    }),
    "llama.cpp",
  );
  // llama.cpp forzado sin host: cae a zAI
  assert.equal(
    resolveActiveProvider({ LLM_PROVIDER: "llama.cpp", ZAI_API_KEY: "k" }),
    "zAI",
  );
});

test("LLM_PROVIDER con valor desconocido se ignora", () => {
  assert.equal(
    resolveActiveProvider({
      LLM_PROVIDER: "anthropic",
      LLAMACPP_HOST: "http://a:8080",
    }),
    "llama.cpp",
  );
});
