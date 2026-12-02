/**
 * SPDX-FileCopyrightText: 2024 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
export type UploadBatchStatus = 'queued' | 'uploading' | 'retrying' | 'assembling' | 'finished' | 'failed' | 'cancelled' | 'skipped' | 'blocked'

export interface UploadBatchEntry {
	batchId: string
	path: string
	destination: string
	kind: 'directory' | 'file'
	status: UploadBatchStatus
	size: number
	uploaded: number
	error?: string
}

export type UploadProgress = Pick<UploadBatchEntry, 'status' | 'uploaded' | 'error'>
