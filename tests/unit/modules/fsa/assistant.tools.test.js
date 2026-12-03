import { describe, it, expect, vi } from "vitest";

// Aucune base : seules les fonctions pures de tools.js sont testées.
vi.mock("../../../../modules/fsa/services.js", () => ({}));

const { ordinalInLastUserMessage, numbersInLastReply } = await import(
  "../../../../modules/fsa/assistant/tools.js"
);

const user = (content) => [{ role: "user", content }];

describe("modules/fsa/assistant/tools :: ordinalInLastUserMessage", () => {
  it.each([
    ["ouvre le premier", 1],
    ["Ouvre la première", 1],
    ["1er", 1],
    ["et le deuxième ?", 2],
    ["le second", 2],
    ["le 2e stp", 2],
    ["le 2°", 2],
    ["ouvre le 3ème", 3],
    ["le dernier", -1],
    ["la dernière", -1],
  ])("« %s » → %s", (text, expected) => {
    expect(ordinalInLastUserMessage(user(text))).toBe(expected);
  });

  it.each(["ouvre-le", "ouvre le dossier 125", "ouvre OFF/DMA/25110409/00089"])(
    "« %s » → aucune place",
    (text) => {
      expect(ordinalInLastUserMessage(user(text))).toBeNull();
    },
  );

  it("ne lit que le dernier message de l'utilisateur", () => {
    expect(
      ordinalInLastUserMessage([
        { role: "user", content: "le premier" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "merci" },
      ]),
    ).toBeNull();
  });
});

describe("modules/fsa/assistant/tools :: numbersInLastReply", () => {
  it("renvoie les numéros de la dernière réponse, dans l'ordre, sans doublon", () => {
    const messages = [
      { role: "assistant", content: "Ancienne liste : OFF/AAA/26010101/00001" },
      { role: "user", content: "cherche DMA" },
      {
        role: "assistant",
        content:
          "1. **OFF/DMA/25110409/00089** – Test\n2. OFF/DMA/25121202/00104\nRappel : OFF/DMA/25110409/00089",
      },
      { role: "user", content: "ouvre le premier" },
    ];
    expect(numbersInLastReply(messages)).toEqual([
      "OFF/DMA/25110409/00089",
      "OFF/DMA/25121202/00104",
    ]);
  });
});
