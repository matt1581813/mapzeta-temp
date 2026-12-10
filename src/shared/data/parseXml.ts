import { DOMParser } from '@xmldom/xmldom';
import type { Document } from '@xmldom/xmldom';

/**
 * Parse decoded XML with the same approved Worker-local DOM implementation as the accepted source.
 * @internal
 * @param text Text already produced by the native response decoder; nonempty XML is required.
 * @param mimeType Admitted MIME string, defaulting to application/xml when the server omitted it.
 * @returns A receiver-local XML DOM with the DOM Level 2 subset used by XML resources, never transferred as a Worker payload.
 * @throws Error for empty XML/MIME or actual parser failures; no main-thread parser/RPC fallback.
 */
export function parseXml(text: string, mimeType = 'application/xml'): Document {
  if (text.trim().length === 0 || mimeType.trim().length === 0) {
    throw new TypeError('Resource XML text and MIME type must be nonempty.');
  }
  try {
    return new DOMParser().parseFromString(text, mimeType);
  } catch (error) {
    throw new Error(
      `Resource XML parsing failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}
