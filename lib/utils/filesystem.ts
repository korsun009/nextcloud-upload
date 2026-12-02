/*!
 * SPDX-FileCopyrightText: 2024 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
// Helpers for the File and Directory API
import { waitForUploadValue } from './uploadBatch.ts'

/**
 * Retry a temporarily unreadable local file once. Permissions and missing
 * files require user intervention and should fail immediately.
 *
 * @param entry The file handle returned by the browser.
 * @param signal Cancels a pending read or retry.
 */
export async function readFileEntry(entry: FileSystemFileEntry, signal?: AbortSignal): Promise<File> {
	const read = () => {
		signal?.throwIfAborted()
		return waitForUploadValue(new Promise<File>((resolve, reject) => entry.file(resolve, reject)), signal)
	}
	try {
		return await read()
	} catch (error) {
		signal?.throwIfAborted()
		if ((error as DOMException | null)?.name !== 'NotReadableError') {
			throw error
		}
		await waitForUploadValue(new Promise<void>((resolve) => setTimeout(resolve, 100)), signal)
		return read()
	}
}

/**
 * Detect entries even when the browser doesn't expose their constructors.
 *
 * @param value Candidate drag-and-drop entry.
 */
export function isFileSystemEntry(value: unknown): value is FileSystemEntry {
	return (typeof FileSystemEntry === 'function' && value instanceof FileSystemEntry)
		|| (typeof value === 'object' && value !== null
			&& 'isFile' in value && typeof value.isFile === 'boolean'
			&& 'isDirectory' in value && typeof value.isDirectory === 'boolean'
			&& 'fullPath' in value && typeof value.fullPath === 'string')
}

/**
 * Check whether this entry provides a directory reader.
 *
 * @param value Candidate drag-and-drop entry.
 */
export function isFileSystemDirectoryEntry(value: unknown): value is FileSystemDirectoryEntry {
	return (typeof FileSystemDirectoryEntry === 'function' && value instanceof FileSystemDirectoryEntry)
		|| (isFileSystemEntry(value) && value.isDirectory && 'createReader' in value && typeof value.createReader === 'function')
}

/**
 * Check whether this entry provides a file reader.
 *
 * @param value Candidate drag-and-drop entry.
 */
export function isFileSystemFileEntry(value: unknown): value is FileSystemFileEntry {
	return (typeof FileSystemFileEntry === 'function' && value instanceof FileSystemFileEntry)
		|| (isFileSystemEntry(value) && value.isFile && 'file' in value && typeof value.file === 'function')
}
