/**
 * Masks ingest keys in anything the SDK prints: errors end up in terminals,
 * log files and CI output. Keeps enough to tell keys apart ("pa_sec_47rL…").
 */
export const redactKeys = (text: string): string =>
	text
		.replace(/\b(pa_(?:pub|sec)_[0-9A-Za-z]{4})[0-9A-Za-z]+/g, '$1…')
		// Any other collector's ?key= / ?api_key= / ?token= values.
		.replace(/([?&](?:key|api_key|apikey|token)=)(?!pa_)([^&#\s"]{4})[^&#\s"]+/gi, '$1$2…')

/** True when a string is (just) an ingest key rather than a URL. */
export const isBareKey = (text: string): boolean => /^\s*pa_(?:pub|sec)_[0-9A-Za-z]+\s*$/.test(text)
