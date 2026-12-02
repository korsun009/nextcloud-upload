/**
 * SPDX-FileCopyrightText: 2024 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Append a child name to a path relative to the upload root.
 *
 * @param parent Relative parent directory.
 * @param name Child name.
 */
export function joinUploadPath(parent: string, name: string): string {
	return [parent, name].filter(Boolean).join('/').replace(/^\/+/, '')
}

/** Generate a unique batch or temporary workspace identifier. */
export function newUploadId(): string {
	return crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * A directory reader or open dialog may outlive the upload that initiated it.
 *
 * @param selection The pending browser or conflict-picker result.
 * @param signal Aborts pending reads or queued work.
 */
export async function waitForUploadValue<T>(selection: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) {
		return selection
	}
	let cancel: () => void
	const aborted = new Promise<never>((_, reject) => {
		cancel = () => reject(signal.reason)
		signal.addEventListener('abort', cancel, { once: true })
		if (signal.aborted) {
			cancel()
		}
	})
	try {
		return await Promise.race([selection, aborted])
	} finally {
		signal.removeEventListener('abort', cancel!)
	}
}
