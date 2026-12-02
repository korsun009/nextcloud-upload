/*!
 * SPDX-FileCopyrightText: 2022 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
export const getMaxChunksSize = function(fileSize: number | undefined = undefined): number {
	const maxChunkSize = window.OC?.appConfig?.files?.max_chunk_size
	if (maxChunkSize <= 0) {
		return 0
	}

	// Unconfigured servers use 10 MiB. Apply the chunk count limit to that default as well.
	const configuredSize = Number(maxChunkSize)
	const minimumChunkSize = Number.isFinite(configuredSize)
		? Math.max(configuredSize, 5 * 1024 * 1024)
		: 10 * 1024 * 1024

	if (fileSize === undefined) {
		return minimumChunkSize
	}

	// Adapt chunk size to fit the file in 10000 chunks for chunked upload v2
	return Math.max(minimumChunkSize, Math.ceil(fileSize / 10000))
}
