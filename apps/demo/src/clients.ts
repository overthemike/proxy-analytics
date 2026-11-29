import axios from 'axios'
import ky from 'ky'

/** The three ways the demo talks to the API, so every interception path gets exercised. */
export type ClientName = 'fetch' | 'axios' | 'ky'

export const CLIENTS: Record<ClientName, { label: string; note: string }> = {
	fetch: { label: 'fetch', note: 'fetch() + Response#json' },
	axios: { label: 'axios', note: 'XMLHttpRequest + JSON.parse' },
	ky: { label: 'ky', note: 'fetch() + Response#text + JSON.parse' },
}

export async function getJson<T>(client: ClientName, url: string): Promise<T> {
	switch (client) {
		case 'fetch': {
			const res = await fetch(url)
			if (!res.ok) throw new Error(`${res.status} ${url}`)
			return (await res.json()) as T
		}
		case 'axios':
			return (await axios.get<T>(url, { adapter: 'xhr' })).data
		case 'ky':
			return ky.get(url).json<T>()
	}
}

export async function postJson<T>(url: string, body: unknown): Promise<T> {
	return ky.post(url, { json: body }).json<T>()
}
