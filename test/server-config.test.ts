import { describe, expect, it } from "vitest";
import { listenOptions } from "../src/server/config.ts";

describe("engine listening configuration", () => {
  it("defaults to loopback and accepts hosting platform settings and CLI overrides", () => {
    expect(listenOptions({}, {})).toEqual({ host: "127.0.0.1", port: 4317 });
    expect(listenOptions({}, { PORT: "8080", ORCH_HOST: "0.0.0.0" })).toEqual({ host: "0.0.0.0", port: 8080 });
    expect(listenOptions({ port: "9000", host: "::" }, { PORT: "8080", ORCH_HOST: "0.0.0.0" })).toEqual({ host: "::", port: 9000 });
  });
  it("rejects invalid listener settings before starting the service", () => {
    for (const port of ["0", "65536", "NaN", "1.5", ""]) expect(() => listenOptions({}, { PORT: port })).toThrow(/port/);
    expect(() => listenOptions({ host: " " }, {})).toThrow(/host/);
  });
});
