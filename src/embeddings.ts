import OpenAI from "openai";
import {
  collectWithheldValues,
  nameHoldsValue,
  withholdSecretFields,
} from "./services/secret_fields.js";
import { config } from "./config.js";

/** Bound each embedding request so a slow provider cannot stall callers. */
export const EMBEDDING_REQUEST_TIMEOUT_MS = 5000;

const openai = config.openaiApiKey
  ? new OpenAI({
      apiKey: config.openaiApiKey,
      timeout: EMBEDDING_REQUEST_TIMEOUT_MS,
      maxRetries: 0,
    })
  : null;

/**
 * Generate an embedding vector from text.
 *
 * Supports multiple providers (priority order):
 * 1. OpenAI (if OPENAI_API_KEY is set) - uses text-embedding-3-small (1536 dimensions)
 * 2. Future: Add support for Cohere, Hugging Face, local models, etc.
 *
 * Returns null if no provider is configured.
 */
export interface EmbeddingAcquisitionTrace {
  reason?: "embedding_not_configured" | "embedding_unavailable" | "invalid_embedding";
}
export async function generateEmbedding(
  text: string,
  trace?: EmbeddingAcquisitionTrace
): Promise<number[] | null> {
  // OpenAI provider
  if (openai) {
    try {
      const response = await openai.embeddings.create({
        model: "text-embedding-3-small",
        input: text,
      });

      const embedding = response.data[0]?.embedding;
      if (embedding && embedding.length === 1536) {
        return embedding;
      }
      if (trace) trace.reason = "invalid_embedding";
      console.error("Invalid embedding dimensions from OpenAI:", embedding?.length);
      return null;
    } catch (error) {
      if (trace) trace.reason = "embedding_unavailable";
      console.error("Error generating embedding with OpenAI:", error);
      return null;
    }
  }

  if (trace) trace.reason = "embedding_not_configured";
  // Future: Add other providers here
  // - Cohere: cohere.createClient({ apiKey: config.cohereApiKey })
  // - Hugging Face: fetch('https://api-inference.huggingface.co/...')
  // - Local Ollama: fetch('http://localhost:11434/api/embeddings')
  // - Sentence Transformers via local API

  return null;
}

/**
 * Generate embedding text from a record's properties and type.
 * This creates a searchable text representation for semantic search.
 */
export function getRecordText(type: string, properties: Record<string, unknown>): string {
  const propsText = JSON.stringify(properties);
  return `${type} ${propsText}`;
}

/**
 * Generate searchable text for an entity snapshot (for embedding generation).
 * Used for entity semantic search. Embeds structured output: entity_type,
 * canonical_name, and snapshot fields. Structure drives what is searchable.
 */
export function getEntitySearchableText(
  entityType: string,
  canonicalName: string,
  snapshot: Record<string, unknown>,
  earlierValues?: ReadonlySet<string>
): string {
  const snapshotText = JSON.stringify(withholdSecretFields(snapshot, { entityData: true }));
  // The name is judged against the values stored earlier too, not only the
  // fields the snapshot holds now.
  const held = collectWithheldValues(snapshot);
  for (const value of earlierValues ?? []) held.add(value);
  const name = nameHoldsValue(canonicalName, held) ? "" : canonicalName;
  return `${entityType} ${name} ${snapshotText}`;
}
