/**
 * Unit tests for Entity Resolution Service
 * 
 * Tests deterministic entity ID generation and canonical name normalization.
 */

import { describe, it, expect } from "vitest";
import {
  CanonicalNameUnresolvedError,
  deriveCanonicalNameFromFields,
  deriveCanonicalNameFromFieldsWithTrace,
  formatCanonicalNameForStorage,
  generateEntityId,
  normalizeEntityValue,
} from "../../src/services/entity_resolution.js";
import { getSchemaDefinition } from "../../src/services/schema_definitions.js";

describe("Entity Resolution Service", () => {
  describe("date-only message identity (#2957)", () => {
    const schema = getSchemaDefinition("message")!.schema_definition;

    it("versions the opted-in identity rule", () => {
      expect(getSchemaDefinition("message")!.schema_version).toBe("2.0");
      expect(schema.date_only_identity_digest).toEqual({
        date_field: "sent_at", content_field: "body",
      });
    });

    for (const threadId of [undefined, "thread-2957"]) {
      it(`separates different bodies and deduplicates repeats ${threadId ?? "without a thread"}`, () => {
        const fields = {
          sender: "Alex Example",
          sent_at: "2026-01-15",
          body: "first email",
          ...(threadId ? { thread_id: threadId } : {}),
        };
        const first = deriveCanonicalNameFromFieldsWithTrace("message", fields, schema);
        const second = deriveCanonicalNameFromFieldsWithTrace(
          "message", { ...fields, body: "second email" }, schema
        );
        const repeat = deriveCanonicalNameFromFieldsWithTrace("message", { ...fields }, schema);

        expect(generateEntityId("message", first.canonicalName)).not.toBe(
          generateEntityId("message", second.canonicalName)
        );
        expect(generateEntityId("message", first.canonicalName)).toBe(
          generateEntityId("message", repeat.canonicalName)
        );
        expect(first.identityRule).toBe(
          threadId
            ? "composite:thread_id+sender+sent_at"
            : "composite:sender+sent_at"
        );
      });
    }

    it("keeps full-timestamp identity independent of body", () => {
      const fields = { sender: "Alex Example", sent_at: "2026-01-15T12:30:00Z", body: "one" };
      const first = deriveCanonicalNameFromFieldsWithTrace("message", fields, schema);
      const second = deriveCanonicalNameFromFieldsWithTrace(
        "message", { ...fields, body: "two" }, schema
      );
      expect(first.canonicalName).toBe("message:Alex Example|2026-01-15T12:30:00Z");
      expect(second.canonicalName).toBe(first.canonicalName);
      const later = deriveCanonicalNameFromFieldsWithTrace(
        "message", { ...fields, sent_at: "2026-01-15T12:31:00Z" }, schema
      );
      expect(generateEntityId("message", later.canonicalName)).not.toBe(
        generateEntityId("message", first.canonicalName)
      );
    });

    it("keeps earlier registered schemas on their original identity", () => {
      const oldSchema = { canonical_name_fields: schema.canonical_name_fields };
      const fields = { sender: "Alex Example", sent_at: "2026-01-15", body: "one" };
      const first = deriveCanonicalNameFromFieldsWithTrace("message", fields, oldSchema);
      const second = deriveCanonicalNameFromFieldsWithTrace(
        "message", { ...fields, body: "two" }, oldSchema
      );
      expect(second.canonicalName).toBe(first.canonicalName);
    });

    it("refuses a date-only message without body", () => {
      try {
        deriveCanonicalNameFromFieldsWithTrace(
          "message", { sender: "Alex Example", sent_at: "2026-01-15" }, schema
        );
        throw new Error("Expected date-only identity refusal");
      } catch (error) {
        expect(error).toBeInstanceOf(CanonicalNameUnresolvedError);
        expect((error as CanonicalNameUnresolvedError).hint).toMatch(/non-empty body/);
        expect((error as CanonicalNameUnresolvedError).hint).toMatch(/target_id/);
      }
    });
  });

  describe("generateEntityId", () => {
    it("keeps title-like path segments in URL names of people and contacts", () => {
      for (const entityType of ["person", "contact"]) {
        const prefixes = [
          "",
          `${entityType}:`,
          `${entityType.toUpperCase()}: `,
          `${entityType}:${entityType}:`,
        ];
        for (const prefix of prefixes) {
          const ids = ["Dr", "Mr", "Ms"].map((token) =>
            generateEntityId(entityType, `${prefix}https://example.test/${token}/profile`)
          );
          expect(new Set(ids).size).toBe(3);
          expect(
            formatCanonicalNameForStorage(entityType, `${prefix}https://example.test/Dr/profile`)
          ).toContain("https://example.test/Dr/profile");
        }
        expect(formatCanonicalNameForStorage(entityType, "Dr. Ada Example")).toBe("Ada Example");
      }
    });

    it("should generate deterministic IDs for same input", () => {
      const id1 = generateEntityId("company", "Acme Corp");
      const id2 = generateEntityId("company", "Acme Corp");
      
      expect(id1).toBe(id2);
      expect(id1).toMatch(/^ent_[a-f0-9]{24}$/);
    });

    it("should generate different IDs for different entity types", () => {
      const id1 = generateEntityId("company", "Acme");
      const id2 = generateEntityId("person", "Acme");
      
      expect(id1).not.toBe(id2);
    });

    it("should generate same ID for companies with different suffixes", () => {
      // Normalization removes common suffixes, so "Acme Corp" and "Acme Inc" both become "acme"
      const id1 = generateEntityId("company", "Acme Corp");
      const id2 = generateEntityId("company", "Acme Inc");
      
      expect(id1).toBe(id2); // Both normalize to "acme"
    });

    it("should generate same ID regardless of input case", () => {
      const id1 = generateEntityId("company", "acme corp");
      const id2 = generateEntityId("company", "ACME CORP");
      const id3 = generateEntityId("company", "Acme Corp");
      
      expect(id1).toBe(id2);
      expect(id2).toBe(id3);
    });

    it("should generate same ID regardless of whitespace", () => {
      const id1 = generateEntityId("company", "Acme  Corp");
      const id2 = generateEntityId("company", "Acme Corp");
      const id3 = generateEntityId("company", "  Acme Corp  ");

      expect(id1).toBe(id2);
      expect(id2).toBe(id3);
    });

    it("should NOT collapse bare SA/AG legal-form suffixes (false-merge guard)", () => {
      // "SA" (Spanish/French sociedad anonima) and "AG" (German
      // Aktiengesellschaft) are NOT stripped as legal-entity suffixes,
      // because this exact-match path isn't gated by the fuzzy-match
      // threshold — an incorrect strip here silently merges distinct
      // companies that happen to share a base name across locales (e.g.
      // "Banco SA" vs "Banco AG" are two different companies, not suffix
      // variants of the same one).
      const bare = generateEntityId("company", "Banco");
      const sa = generateEntityId("company", "Banco SA");
      const ag = generateEntityId("company", "Banco AG");

      expect(sa).not.toBe(bare);
      expect(ag).not.toBe(bare);
      expect(sa).not.toBe(ag);
    });

    it("should still collapse Inc/LLC company suffix variants to one ID", () => {
      const id1 = generateEntityId("company", "Acme Inc");
      const id2 = generateEntityId("company", "Acme LLC");
      const id3 = generateEntityId("company", "Acme");

      expect(id1).toBe(id2);
      expect(id2).toBe(id3);
    });

    it("should handle empty string", () => {
      const id = generateEntityId("company", "");
      
      expect(id).toMatch(/^ent_[a-f0-9]{24}$/);
    });

    it("should handle special characters", () => {
      const id1 = generateEntityId("company", "Acme & Co.");
      const id2 = generateEntityId("company", "Acme & Co.");
      
      expect(id1).toBe(id2);
      expect(id1).toMatch(/^ent_[a-f0-9]{24}$/);
    });

    it("should generate IDs with correct prefix and length", () => {
      const id = generateEntityId("company", "Test Company");
      
      expect(id).toMatch(/^ent_/);
      expect(id.length).toBe(28); // "ent_" (4) + hash (24)
    });
  });

  describe("normalizeEntityValue", () => {
    describe("Company normalization", () => {
      it("should remove Inc suffix", () => {
        expect(normalizeEntityValue("company", "Acme Inc")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme Inc.")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme INC")).toBe("acme");
      });

      it("should remove LLC suffix", () => {
        expect(normalizeEntityValue("company", "Acme LLC")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme LLC.")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme llc")).toBe("acme");
      });

      it("should remove Ltd suffix", () => {
        expect(normalizeEntityValue("company", "Acme Ltd")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme Ltd.")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme LTD")).toBe("acme");
      });

      it("should remove Corp suffix", () => {
        expect(normalizeEntityValue("company", "Acme Corp")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme Corp.")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme CORP")).toBe("acme");
      });

      it("should remove Corporation suffix", () => {
        expect(normalizeEntityValue("company", "Acme Corporation")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme CORPORATION")).toBe("acme");
      });

      it("should remove Co suffix", () => {
        expect(normalizeEntityValue("company", "Acme Co")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme Co.")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme CO")).toBe("acme");
      });

      it("should remove Company suffix", () => {
        expect(normalizeEntityValue("company", "Acme Company")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme COMPANY")).toBe("acme");
      });

      it("should remove Limited suffix", () => {
        expect(normalizeEntityValue("company", "Acme Limited")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme LIMITED")).toBe("acme");
      });

      it("should handle companies without suffixes", () => {
        expect(normalizeEntityValue("company", "Acme")).toBe("acme");
        expect(normalizeEntityValue("company", "Tesla")).toBe("tesla");
      });

      it("should NOT strip bare SA/AG as legal-entity suffixes (false-merge guard)", () => {
        // Regression guard: "Banco SA" and "Banco AG" are different real
        // companies (Spanish sociedad anonima vs German Aktiengesellschaft)
        // that happen to share a base name. Bare `sa`/`ag` are two-letter
        // tokens with high collision risk, and this normalization feeds the
        // exact-match path directly (not gated by the fuzzy threshold), so
        // they are deliberately excluded from the stripped-suffix list.
        expect(normalizeEntityValue("company", "Banco SA")).toBe("banco sa");
        expect(normalizeEntityValue("company", "Banco AG")).toBe("banco ag");
        expect(normalizeEntityValue("company", "Banco SA")).not.toBe(
          normalizeEntityValue("company", "Banco AG")
        );
        expect(normalizeEntityValue("company", "Banco SA")).not.toBe(
          normalizeEntityValue("company", "Banco")
        );
      });

      it("should normalize organization type same as company", () => {
        expect(normalizeEntityValue("organization", "Acme Corp")).toBe("acme");
        expect(normalizeEntityValue("organization", "Acme LLC")).toBe("acme");
      });
    });

    describe("Person/contact normalization", () => {
      it("should remove honorifics for person type", () => {
        expect(normalizeEntityValue("person", "Dr. John Doe")).toBe("john doe");
        expect(normalizeEntityValue("person", "Mr. Smith")).toBe("smith");
        expect(normalizeEntityValue("contact", "Mrs. Jane Doe")).toBe("jane doe");
      });

      it("should remove generational suffixes for person type", () => {
        expect(normalizeEntityValue("person", "John Doe Jr.")).toBe("john doe");
        expect(normalizeEntityValue("person", "John Doe III")).toBe("john doe");
      });
    });

    describe("Non-company normalization", () => {
      it("should not remove company suffixes for non-company types", () => {
        expect(normalizeEntityValue("product", "Widget Corp")).toBe("widget corp");
      });

      it("should still normalize case and whitespace", () => {
        expect(normalizeEntityValue("person", "John  Doe")).toBe("john doe");
        expect(normalizeEntityValue("person", "  John Doe  ")).toBe("john doe");
        expect(normalizeEntityValue("person", "JOHN DOE")).toBe("john doe");
      });
    });

    describe("Edge cases", () => {
      it("should handle empty string", () => {
        expect(normalizeEntityValue("company", "")).toBe("");
        expect(normalizeEntityValue("person", "")).toBe("");
      });

      it("should handle whitespace only", () => {
        expect(normalizeEntityValue("company", "   ")).toBe("");
        expect(normalizeEntityValue("person", "  \n  ")).toBe("");
      });

      it("should handle special characters", () => {
        expect(normalizeEntityValue("company", "Acme & Co.")).toBe("acme &");
        expect(normalizeEntityValue("company", "AT&T Inc")).toBe("at&t");
      });

      it("should handle multiple spaces", () => {
        expect(normalizeEntityValue("company", "Acme    Corp")).toBe("acme");
        expect(normalizeEntityValue("person", "John    Doe")).toBe("john doe");
      });

      it("should handle mixed case suffixes", () => {
        expect(normalizeEntityValue("company", "Acme InC")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme LlC")).toBe("acme");
      });

      it("should handle period after suffix", () => {
        expect(normalizeEntityValue("company", "Acme Inc.")).toBe("acme");
        expect(normalizeEntityValue("company", "Acme LLC.")).toBe("acme");
      });

      it("should handle company with suffix in middle", () => {
        expect(normalizeEntityValue("company", "Inc Acme")).toBe("inc acme");
        expect(normalizeEntityValue("company", "Corp Acme Corp")).toBe("corp acme");
      });

      it("should strip punctuation for consistent matching", () => {
        expect(normalizeEntityValue("company", "Acme, Inc.")).toBe("acme");
        expect(normalizeEntityValue("person", "John-Paul Doe")).toBe("john paul doe");
        expect(normalizeEntityValue("task", "Follow up (urgent)")).toBe("follow up urgent");
        expect(normalizeEntityValue("company", "O'Reilly")).toBe("o reilly");
      });
    });

    describe("Determinism", () => {
      it("should be deterministic across multiple calls", () => {
        const values = Array(100)
          .fill(null)
          .map(() => normalizeEntityValue("company", "Acme Corp"));
        
        const allSame = values.every((v) => v === values[0]);
        expect(allSame).toBe(true);
        expect(values[0]).toBe("acme");
      });

      it("should normalize same input identically", () => {
        const inputs = [
          "Acme Corp",
          "ACME CORP",
          "acme corp",
          "Acme  Corp",
          "  Acme Corp  ",
        ];
        
        const normalized = inputs.map((input) =>
          normalizeEntityValue("company", input)
        );
        
        const allSame = normalized.every((v) => v === normalized[0]);
        expect(allSame).toBe(true);
      });
    });
  });

  describe("formatCanonicalNameForStorage", () => {
    it("preserves email shape for contact identifiers (no hyphen stripping)", () => {
      expect(normalizeEntityValue("contact", "shared-user@example.com")).toBe(
        "shared-user@example.com",
      );
      expect(formatCanonicalNameForStorage("contact", "Shared-User@Example.com")).toBe(
        "shared-user@example.com",
      );
    });

    it("preserves casing while matching normalizeEntityValue for hashing", () => {
      const raw = "Acme Corp";
      const stored = formatCanonicalNameForStorage("company", raw);
      expect(stored).toBe("Acme");
      expect(normalizeEntityValue("company", stored)).toBe(
        normalizeEntityValue("company", raw),
      );
      expect(generateEntityId("company", stored)).toBe(
        generateEntityId("company", raw),
      );
    });

    it("preserves mixed case for non-company types", () => {
      const raw = "Quarterly OKR Review";
      const stored = formatCanonicalNameForStorage("task", raw);
      expect(stored).toBe("Quarterly OKR Review");
      expect(normalizeEntityValue("task", stored)).toBe(
        normalizeEntityValue("task", raw),
      );
    });

    it("strips honorifics without lowercasing person names", () => {
      expect(formatCanonicalNameForStorage("person", "Dr. Jane Doe")).toBe(
        "Jane Doe",
      );
      expect(normalizeEntityValue("person", "Dr. Jane Doe")).toBe(
        normalizeEntityValue("person", "Jane Doe"),
      );
    });
  });

  describe("deriveCanonicalNameFromFields", () => {
    it("should prefer stable IDs over metadata fields (email_message)", () => {
      const canonical = deriveCanonicalNameFromFields("email_message", {
        source: "gmail",
        message_id: "19c7482c87b8e406",
        subject: "Your API usage limits have increased",
      });

      expect(canonical).toContain("19c7482c87b8e406");
      expect(canonical).not.toBe("gmail");

      const entityId = generateEntityId("email_message", canonical);
      expect(entityId).toMatch(/^ent_[a-f0-9]{24}$/);
    });

    it("should produce different IDs for different message IDs (email_message)", () => {
      const c1 = deriveCanonicalNameFromFields("email_message", {
        source: "gmail",
        message_id: "a",
      });
      const c2 = deriveCanonicalNameFromFields("email_message", {
        source: "gmail",
        message_id: "b",
      });

      expect(generateEntityId("email_message", c1)).not.toBe(generateEntityId("email_message", c2));
    });

    it("should prioritize turn_key for agent_message identity", () => {
      const canonical = deriveCanonicalNameFromFields("agent_message", {
        role: "user",
        content: "",
        turn_key: "cursor:chat:turn-7",
      });

      expect(canonical).toContain("turn_key");
      expect(canonical).toContain("cursor:chat:turn-7");
    });

    it("should generate different IDs for empty-content agent messages with different turn_key", () => {
      const c1 = deriveCanonicalNameFromFields("agent_message", {
        role: "user",
        content: "",
        turn_key: "cursor:chat:turn-1",
      });
      const c2 = deriveCanonicalNameFromFields("agent_message", {
        role: "user",
        content: "",
        turn_key: "cursor:chat:turn-2",
      });

      expect(generateEntityId("agent_message", c1)).not.toBe(generateEntityId("agent_message", c2));
    });

    it("should prioritize turn_key for conversation_message identity (Phase 2 rename of agent_message)", () => {
      const canonical = deriveCanonicalNameFromFields("conversation_message", {
        role: "user",
        content: "",
        turn_key: "cursor:chat:turn-9",
      });

      expect(canonical).toContain("turn-9");
    });

    it("preserves source casing for name-based entities", () => {
      const canonical = deriveCanonicalNameFromFields("company", {
        name: "Acme Corporation",
      });
      expect(canonical).toBe("Acme");
      expect(generateEntityId("company", canonical)).toBe(
        generateEntityId("company", "acme corp"),
      );
    });

    // Audit finding #1: two receipts for the same merchant but different
    // totals and dates were collapsing into a single entity because the
    // canonical name was only derived from merchant. With schema-declared
    // canonical_name_fields the composite of (merchant, total_amount,
    // receipt_date) must distinguish them.
    it("produces distinct canonical names for two Ecoveritas receipts with different totals (schema-declared composite)", () => {
      const schema = {
        canonical_name_fields: [
          "merchant",
          "total_amount",
          "receipt_date",
        ],
      };
      const c1 = deriveCanonicalNameFromFields(
        "receipt",
        {
          merchant: "Ecoveritas",
          total_amount: 42.5,
          receipt_date: "2024-05-01",
        },
        schema,
      );
      const c2 = deriveCanonicalNameFromFields(
        "receipt",
        {
          merchant: "Ecoveritas",
          total_amount: 78.9,
          receipt_date: "2024-05-03",
        },
        schema,
      );
      expect(c1).not.toBe(c2);
      expect(generateEntityId("receipt", c1)).not.toBe(
        generateEntityId("receipt", c2),
      );
    });

    // When none of the schema-declared composite fields have values, the
    // canonical derivation must not fall back to a generic enum-like token
    // (currency=EUR) that would collapse every receipt in the system.
    it("refuses to hash an enum-like single-value canonical fallback (EUR-only receipt)", () => {
      const schema = {
        canonical_name_fields: [
          "merchant",
          "total_amount",
          "receipt_date",
        ],
      };
      expect(() =>
        deriveCanonicalNameFromFields(
          "receipt",
          { currency: "EUR" },
          schema,
        ),
      ).toThrow(CanonicalNameUnresolvedError);
    });

    it("refuses to hash when no usable name/id field is present", () => {
      expect(() =>
        deriveCanonicalNameFromFields("contact", {
          status: "active",
          created_at: "2024-05-01",
        }),
      ).toThrow(CanonicalNameUnresolvedError);
    });

    it("refuses to hash when the only name-like field is a rejected token", () => {
      expect(() =>
        deriveCanonicalNameFromFields("contact", { name: "unknown" }),
      ).toThrow(CanonicalNameUnresolvedError);
    });

    it("still resolves via heuristic for an unseeded type without schema", () => {
      // Without any schema, the heuristic fallback picks a reasonable field.
      const canonical = deriveCanonicalNameFromFields("custom_widget", {
        widget_name: "Blue Widget",
      });
      expect(canonical).toBeTruthy();
      expect(typeof canonical).toBe("string");
    });

    // Regression: #1821 — source_name provenance field must never become
    // the canonical_name for auto-discovered entity types.
    describe("source_name / provenance-key exclusion (#1821)", () => {
      it("uses name over source_name when both are present", () => {
        // The reporter stored {name, source_name}; canonical_name must come
        // from `name`, not from the provenance label.
        // Note: formatCanonicalNameForStorage normalises underscores to spaces,
        // so "spy_priority_test" is stored as "spy priority test".
        const result = deriveCanonicalNameFromFieldsWithTrace("spy_priority", {
          name: "spy_priority_test",
          source_name: "stale cache",
        });
        expect(result.canonicalName).toContain("spy priority test");
        expect(result.canonicalName).not.toContain("stale cache");
        expect(result.identityBasis).toBe("heuristic_name");
        expect(result.identityRule).toBe("name_key:name");
      });

      it("refuses to derive canonical_name from source_name alone (no name present)", () => {
        // A second write arriving with only {source_name} must not mint an
        // entity named after the provenance label.
        expect(() =>
          deriveCanonicalNameFromFields("spy_priority", {
            source_name: "stale cache",
          }),
        ).toThrow(CanonicalNameUnresolvedError);
      });

      it("refuses to derive canonical_name from data_source alone", () => {
        expect(() =>
          deriveCanonicalNameFromFields("custom_type", {
            data_source: "webhook_import",
          }),
        ).toThrow(CanonicalNameUnresolvedError);
      });

      it("refuses to derive canonical_name from origin alone", () => {
        expect(() =>
          deriveCanonicalNameFromFields("custom_type", {
            origin: "webhook_import",
          }),
        ).toThrow(CanonicalNameUnresolvedError);
      });

      it("heuristic fallback still picks a legitimate payload field when source_name is also present", () => {
        // When neither name nor id fields are present but another legitimate
        // string field exists alongside source_name, the fallback must pick
        // the legitimate field, not source_name.
        const result = deriveCanonicalNameFromFieldsWithTrace("custom_widget", {
          source_name: "import_batch_7",
          widget_label: "Dashboard Widget",
        });
        expect(result.canonicalName).toContain("Dashboard Widget");
        expect(result.identityBasis).toBe("heuristic_fallback");
        expect(result.identityRule).toContain("widget_label");
      });
    });

    // R1: ordered identity precedence with partial matches.
    describe("ordered identity precedence (R1)", () => {
      const orderedContactSchema = {
        canonical_name_fields: [
          "email",
          "phone",
          { composite: ["full_name", "employer"] },
          "full_name",
        ],
      };

      it("prefers the first single-field rule that matches (email)", () => {
        const result = deriveCanonicalNameFromFieldsWithTrace(
          "contact",
          { email: "jane@example.com", full_name: "Jane Doe" },
          orderedContactSchema,
        );
        expect(result.canonicalName).toContain("jane@example.com");
        expect(result.path[0]).toBe("schema:canonical_name_fields:email");
      });

      it("skips missing single-field rules and uses the next one (phone)", () => {
        const result = deriveCanonicalNameFromFieldsWithTrace(
          "contact",
          { phone: "+15551234567", full_name: "Jane Doe" },
          orderedContactSchema,
        );
        expect(result.canonicalName).toContain("15551234567");
        expect(result.path[0]).toBe("schema:canonical_name_fields:phone");
      });

      it("falls through to composite rule when single fields are absent", () => {
        const result = deriveCanonicalNameFromFieldsWithTrace(
          "contact",
          { full_name: "Jane Doe", employer: "Acme" },
          orderedContactSchema,
        );
        expect(result.canonicalName).toContain("Jane Doe");
        expect(result.canonicalName).toContain("Acme");
        expect(result.path[0]).toBe(
          "schema:canonical_name_fields:composite:full_name+employer",
        );
      });

      it("falls through to a later single-field rule when composite is incomplete", () => {
        const result = deriveCanonicalNameFromFieldsWithTrace(
          "contact",
          { full_name: "Jane Doe" },
          orderedContactSchema,
        );
        expect(result.canonicalName).toContain("Jane Doe");
        expect(result.path[0]).toBe("schema:canonical_name_fields:full_name");
      });

      it("two observations with the same email and different names still produce the same entity id", () => {
        const schema = {
          canonical_name_fields: [
            "email",
            { composite: ["full_name"] },
          ],
        };
        const c1 = deriveCanonicalNameFromFields(
          "contact",
          { email: "j@x.com", full_name: "John" },
          schema,
        );
        const c2 = deriveCanonicalNameFromFields(
          "contact",
          { email: "j@x.com", full_name: "John Smith" },
          schema,
        );
        expect(generateEntityId("contact", c1)).toBe(
          generateEntityId("contact", c2),
        );
      });

      it("two observations with the same name but different emails produce different entity ids", () => {
        const schema = {
          canonical_name_fields: [
            "email",
            { composite: ["full_name"] },
          ],
        };
        const c1 = deriveCanonicalNameFromFields(
          "contact",
          { email: "a@x.com", full_name: "John" },
          schema,
        );
        const c2 = deriveCanonicalNameFromFields(
          "contact",
          { email: "b@x.com", full_name: "John" },
          schema,
        );
        expect(generateEntityId("contact", c1)).not.toBe(
          generateEntityId("contact", c2),
        );
      });

      it("legacy flat string[] still behaves as a single all-or-nothing composite", () => {
        // Legacy invoice-style declaration. All three required.
        const schema = {
          canonical_name_fields: ["invoice_number", "vendor_name", "invoice_date"],
        };
        const allPresent = deriveCanonicalNameFromFieldsWithTrace(
          "invoice",
          { invoice_number: "INV-1", vendor_name: "Acme", invoice_date: "2024-01-01" },
          schema,
        );
        expect(allPresent.canonicalName).toContain("INV-1");
        expect(allPresent.path[0]).toBe(
          "schema:canonical_name_fields:invoice_number,vendor_name,invoice_date",
        );

        // Missing one → falls through to name-key heuristic.
        const partial = deriveCanonicalNameFromFieldsWithTrace(
          "invoice",
          { invoice_number: "INV-1", vendor_name: "Acme" },
          schema,
        );
        expect(partial.path[0]).not.toMatch(/^schema:canonical_name_fields/);
      });

      it("refuses to hash when no ordered rule matches and no heuristic is viable", () => {
        const schema = {
          canonical_name_fields: [
            "tax_id",
            { composite: ["legal_name", "country"] },
          ],
        };
        expect(() =>
          deriveCanonicalNameFromFields(
            "company",
            { status: "active" },
            schema,
          ),
        ).toThrow(CanonicalNameUnresolvedError);
      });
    });

    it("returns a resolver trace path for each derivation rule", () => {
      const schemaPath = deriveCanonicalNameFromFieldsWithTrace(
        "receipt",
        { merchant: "Ecoveritas", total_amount: 42.5, receipt_date: "2024-05-01" },
        { canonical_name_fields: ["merchant", "total_amount", "receipt_date"] },
      );
      expect(schemaPath.path[0]).toMatch(/^schema:canonical_name_fields:/);

      const nameKey = deriveCanonicalNameFromFieldsWithTrace("company", {
        name: "Acme Corporation",
      });
      expect(nameKey.path[0]).toBe("name_key:name");

      const idKey = deriveCanonicalNameFromFieldsWithTrace("email_message", {
        source: "gmail",
        message_id: "19c7482c87b8e406",
      });
      expect(idKey.path[0]).toBe("id_key:message_id");

      const heuristic = deriveCanonicalNameFromFieldsWithTrace("custom_widget", {
        widget_name: "Blue Widget",
      });
      expect(heuristic.path[0]).toBe("heuristic:widget_name");
    });
  });

  describe("Integration - generateEntityId with normalizeEntityValue", () => {
    it("should generate same ID for variations of company name", () => {
      const variations = [
        "Acme Corp",
        "Acme Corporation",
        "Acme Inc",
        "Acme LLC",
        "ACME CORP",
        "acme corp",
      ];
      
      const ids = variations.map((name) => generateEntityId("company", name));
      
      // All variations should produce the same entity ID
      const allSame = ids.every((id) => id === ids[0]);
      expect(allSame).toBe(true);
    });

    it("should generate different IDs for different companies", () => {
      const companies = ["Acme Corp", "Beta Inc", "Gamma LLC"];
      
      const ids = companies.map((name) => generateEntityId("company", name));
      
      // All IDs should be unique
      const uniqueIds = new Set(ids);
      expect(uniqueIds.size).toBe(3);
    });

    it("should be fully deterministic end-to-end", () => {
      const runs = Array(100)
        .fill(null)
        .map(() => generateEntityId("company", "Test Corp"));
      
      const allSame = runs.every((id) => id === runs[0]);
      expect(allSame).toBe(true);
    });
  });
});
