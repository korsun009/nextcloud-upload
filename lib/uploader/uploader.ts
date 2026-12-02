/**
 * SPDX-FileCopyrightText: 2022 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import type { AxiosError, AxiosResponse } from 'axios'
import type { WebDAVClient } from 'webdav'
import type { IDirectory } from '../utils/fileTree.ts'
import type { UploadBatchEntry, UploadBatchStatus, UploadProgress } from './batch.ts'

import { getCurrentUser } from '@nextcloud/auth'
import axios, { isCancel } from '@nextcloud/axios'
import { getCapabilities } from '@nextcloud/capabilities'
import { davGetClient, davRemoteURL, davRootPath, FileType, Folder, Permission } from '@nextcloud/files'
import { encodePath, normalize } from '@nextcloud/paths'
import PCancelable, { CancelError } from 'p-cancelable'
import PQueue from 'p-queue'
import { UploadCancelledError } from '../errors/UploadCancelledError.ts'
import { Upload, Status as UploadStatus } from '../upload.ts'
import { getMaxChunksSize } from '../utils/config.ts'
import { isFileSystemFileEntry, readFileEntry } from '../utils/filesystem.ts'
import { Directory } from '../utils/fileTree.ts'
import { t } from '../utils/l10n.ts'
import logger from '../utils/logger.ts'
import { getChunk, getChunkWorkspaceUrl, initChunkWorkspace, uploadData } from '../utils/upload.ts'
import { joinUploadPath, newUploadId, waitForUploadValue } from '../utils/uploadBatch.ts'
import { Eta } from './eta.ts'

type BatchNode = File | FileSystemEntry | IDirectory
type ConflictHandler = (files: (File | IDirectory)[], path: string) => Promise<(File | IDirectory)[] | false>
type Publish = (path: string, node: BatchNode, status: UploadBatchStatus, progress?: Partial<UploadProgress>) => void
interface Batch {
	batchId: string
	root: string
	abort: AbortController
	publish: Publish
	publishTree: Publish
	errors: unknown[]
	results: Upload[]
}
/**
 * Read errors from both Axios and the WebDAV client.
 *
 * @param error Error reported by the DAV request or upload.
 */
function uploadHttpStatus(error: unknown): number | undefined {
	return (error as AxiosError | undefined)?.response?.status ?? (error as AxiosError | undefined)?.status
}
/**
 * Recognize explicit cancellation from each public upload entry point.
 *
 * @param error Error reported by the DAV request or upload.
 */
function isUploadCancellation(error: unknown): boolean {
	return isCancel(error) || error instanceof UploadCancelledError || error instanceof CancelError || (error instanceof Error && error.name === 'AbortError')
}
/**
 * Describe component and backend errors for batch entries.
 *
 * @param error Error reported by the DAV request or upload.
 */
function uploadErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : (typeof error === 'string' ? error : t('Failed to upload the file'))
}
/**
 * Cancel queued work promptly and let an active request settle before cleaning up its workspace.
 *
 * @param queue The shared request queue.
 * @param signal Aborts pending reads or queued work.
 * @param request Starts the request once scheduled.
 */
function enqueueUploadRequest<T>(queue: PQueue, signal: AbortSignal, request: () => Promise<T>) {
	signal.throwIfAborted()
	const queued = new AbortController()
	const cancelQueued = () => queued.abort(signal.reason)
	const detach = () => signal.removeEventListener('abort', cancelQueued)
	signal.addEventListener('abort', cancelQueued, { once: true })
	return queue.add(() => {
		// Once scheduled, the request owns its signal and must finish settling before cleanup.
		detach()
		signal.throwIfAborted()
		return request()
	}, { signal: queued.signal }).finally(detach)
}

export enum UploaderStatus {
	IDLE = 0,
	UPLOADING = 1,
	PAUSED = 2,
}

export class Uploader {
	// Initialized via setter in the constructor
	private _destinationFolder!: Folder
	private _isPublic: boolean
	private _customHeaders: Record<string, string>

	// Global upload queue
	private _uploadQueue: Array<Upload> = []
	private _jobQueue: PQueue = new PQueue({
		// Maximum number of concurrent uploads
		// @ts-expect-error TS2339 Object has no defined properties
		concurrency: getCapabilities().files?.chunked_upload?.max_parallel_count ?? 5,
	})

	private _queueSize = 0
	private _queueProgress = 0
	private _queueStatus: UploaderStatus = UploaderStatus.IDLE

	private _eta = new Eta()

	private _notifiers: Array<(upload: Upload) => void> = []

	/**
	 * Initialize uploader
	 *
	 * @param isPublic are we in public mode ?
	 * @param destinationFolder the context folder to operate, relative to the root folder
	 */
	constructor(
		isPublic = false,
		destinationFolder?: Folder,
	) {
		this._isPublic = isPublic
		this._customHeaders = {}

		if (!destinationFolder) {
			const source = `${davRemoteURL}${davRootPath}`
			let owner: string

			if (isPublic) {
				owner = 'anonymous'
			} else {
				const user = getCurrentUser()?.uid
				if (!user) {
					throw new Error('User is not logged in')
				}
				owner = user
			}

			destinationFolder = new Folder({
				id: 0,
				owner,
				permissions: Permission.ALL,
				root: davRootPath,
				source,
			})
		}
		this.destination = destinationFolder

		logger.debug('Upload workspace initialized', {
			destination: this.destination,
			root: this.root,
			isPublic,
			maxChunksSize: getMaxChunksSize(),
		})
	}

	/**
	 * Get the upload destination path relative to the root folder
	 */
	get destination(): Folder {
		return this._destinationFolder
	}

	/**
	 * Set the upload destination path relative to the root folder
	 */
	set destination(folder: Folder) {
		if (!folder || folder.type !== FileType.Folder || !folder.source) {
			throw new Error('Invalid destination folder')
		}

		logger.debug('Destination set', { folder })
		this._destinationFolder = folder
	}

	/**
	 * Get the root folder
	 */
	get root() {
		return this._destinationFolder.source
	}

	/**
	 * Get registered custom headers for uploads
	 */
	get customHeaders(): Record<string, string> {
		return structuredClone(this._customHeaders)
	}

	/**
	 * Set a custom header
	 *
	 * @param name The header to set
	 * @param value The string value
	 */
	setCustomHeader(name: string, value: string = ''): void {
		this._customHeaders[name] = value
	}

	/**
	 * Unset a custom header
	 *
	 * @param name The header to unset
	 */
	deleteCustomHeader(name: string): void {
		delete this._customHeaders[name]
	}

	/**
	 * Get the upload queue
	 */
	get queue(): Upload[] {
		return this._uploadQueue
	}

	private reset() {
		// Reset the ETA
		this._eta.reset()
		// If there is no upload in the queue and no job in the queue
		if (this._uploadQueue.length === 0 && this._jobQueue.size === 0) {
			return
		}

		// Reset upload queue but keep the reference
		this._uploadQueue.splice(0, this._uploadQueue.length)
		this._jobQueue.clear()
		this._queueSize = 0
		this._queueProgress = 0
		this._queueStatus = UploaderStatus.IDLE
		logger.debug('Uploader state reset')
	}

	/**
	 * Pause any ongoing upload(s)
	 */
	public pause() {
		this._eta.pause()
		this._jobQueue.pause()
		this._queueStatus = UploaderStatus.PAUSED
		this.updateStats()
		logger.debug('Uploader paused')
	}

	/**
	 * Resume any pending upload(s)
	 */
	public start() {
		this._eta.resume()
		this._jobQueue.start()
		this._queueStatus = UploaderStatus.UPLOADING
		this.updateStats()
		logger.debug('Uploader resumed')
	}

	/**
	 * Get the estimation for the uploading time.
	 */
	get eta(): Eta {
		return this._eta
	}

	/**
	 * Get the upload queue stats
	 */
	get info() {
		return {
			size: this._queueSize,
			progress: this._queueProgress,
			status: this._queueStatus,
		}
	}

	private updateStats() {
		const size = this._uploadQueue.map((upload) => upload.size)
			.reduce((partialSum, a) => partialSum + a, 0)
		const uploaded = this._uploadQueue.map((upload) => upload.uploaded)
			.reduce((partialSum, a) => partialSum + a, 0)

		this._eta.update(uploaded, size)
		this._queueSize = size
		this._queueProgress = uploaded

		// If already paused keep it that way
		if (this._queueStatus !== UploaderStatus.PAUSED) {
			const pending = this._uploadQueue.find(({ status }) => [
				UploadStatus.INITIALIZED,
				UploadStatus.UPLOADING,
				UploadStatus.ASSEMBLING,
			].includes(status))
			if (this._jobQueue.size > 0 || pending) {
				this._queueStatus = UploaderStatus.UPLOADING
			} else {
				this._eta.reset()
				this._queueStatus = UploaderStatus.IDLE
			}
		}
	}

	addNotifier(notifier: (upload: Upload) => void) {
		this._notifiers.push(notifier)
	}

	removeNotifier(notifier: (upload: Upload) => void): void {
		this._notifiers = this._notifiers.filter((registered) => registered !== notifier)
	}

	/**
	 * Notify listeners of the upload completion
	 *
	 * @param upload The upload that finished
	 */
	private _notifyAll(upload: Upload): void {
		for (const notifier of this._notifiers) {
			try {
				notifier(upload)
			} catch (error) {
				logger.warn('Error in upload notifier', { error, source: upload.source })
			}
		}
	}

	/**
	 * Uploads multiple files or folders while preserving the relative path (if available)
	 *
	 * @param destination The destination path relative to the root folder. e.g. /foo/bar (a file "a.txt" will be uploaded then to "/foo/bar/a.txt")
	 * @param filesToUpload Files and folders selected for transfer.
	 * @param callback Callback that receives the nodes in the current folder and the current path to allow resolving conflicts, all nodes that are returned will be uploaded (if a folder does not exist it will be created)
	 * @return Cancelable promise that resolves to an array of uploads
	 *
	 * @example
	 * ```ts
	 * // For example this is from handling the onchange event of an input[type=file]
	 * async handleFiles(files: File[]) {
	 *   this.uploads = await this.uploader.batchUpload('uploads', files, this.handleConflicts)
	 * }
	 *
	 * async handleConflicts(nodes: File[], currentPath: string) {
	 *   const conflicts = getConflicts(nodes, this.fetchContent(currentPath))
	 *   if (conflicts.length === 0) {
	 *     // No conflicts so upload all
	 *     return nodes
	 *   } else {
	 *     // Open the conflict picker to resolve conflicts
	 *     try {
	 *       const { selected, renamed } = await openConflictPicker(currentPath, conflicts, this.fetchContent(currentPath), { recursive: true })
	 *       return [...selected, ...renamed]
	 *     } catch (e) {
	 *       return false
	 *     }
	 *   }
	 * }
	 * ```
	 */
	batchUpload(destination: string, filesToUpload: (File | FileSystemEntry)[], callback: ConflictHandler = async (nodes) => nodes): PCancelable<Upload[]> {
		const root = this.root
		const target = `${root.replace(/\/$/, '')}/${destination.replace(/^\//, '')}`
		const batchId = newUploadId()
		const abort = new AbortController()
		const results: Upload[] = []
		const errors: unknown[] = []
		const entries = new Map<string, UploadBatchEntry>()
		const publish: Publish = (path, node, status, progress = {}) => {
			if (!path) {
				return
			}
			const previous = entries.get(path)
			if (status === 'queued' && previous) {
				return
			}
			const directory = node instanceof Directory || ('isDirectory' in node && node.isDirectory)
			const detail: UploadBatchEntry = {
				batchId,
				path,
				destination: target,
				kind: directory ? 'directory' : 'file',
				size: !directory && 'size' in node ? node.size : 0,
				uploaded: previous?.uploaded ?? 0,
				...progress,
				status,
			}
			if (previous?.status === status && previous?.uploaded === detail.uploaded && previous?.error === detail.error) {
				return
			}
			entries.set(path, detail)
			this.eta.dispatchEvent(new CustomEvent('upload-batch-entry', { detail }))
		}
		const publishTree: Publish = (path, node, status, progress) => {
			publish(path, node, status, progress)
			if (node instanceof Directory) {
				for (const child of node.children) {
					publishTree(joinUploadPath(path, child.name), child, status, progress)
				}
			}
		}
		return new PCancelable((resolve, reject, onCancel) => {
			onCancel.shouldReject = false
			onCancel(() => abort.abort(new CancelError()))
			const rootFolder = new Directory('')
			const batchUpload = new Upload(target, false, 0, rootFolder)
			this._uploadQueue.push(batchUpload)
			batchUpload.signal.addEventListener('abort', () => abort.abort(new UploadCancelledError()), { once: true })
			const batch = { batchId, root, abort, publish, publishTree, errors, results }
			const run = async () => {
				for (const file of filesToUpload) {
					publish(joinUploadPath('', ('webkitRelativePath' in file && file.webkitRelativePath) || file.name), file, 'queued')
				}
				try {
					await rootFolder.addChildren(filesToUpload, (path, node, error) => {
						errors.push(error)
						publish(path, node, 'failed', { error: uploadErrorMessage(error) })
					}, abort.signal)
				} finally {
					publishTree('', rootFolder, 'queued')
				}
				batchUpload.status = UploadStatus.UPLOADING
				const { origin } = new URL(root)
				const client = davGetClient(origin + encodePath(root.slice(origin.length)), this.customHeaders)
				await this.uploadDirectory(destination, '', rootFolder, callback, client, batch)
				if (abort.signal.aborted) {
					throw abort.signal.reason
				}
				if (errors.length > 0) {
					throw new AggregateError(errors, t('Failed to upload the file'))
				}
				batchUpload.status = UploadStatus.FINISHED
			}
			const settle = async () => {
				try {
					await run()
					resolve(results)
				} catch (error) {
					const cancelled = isUploadCancellation(error)
					batchUpload.status = cancelled ? UploadStatus.CANCELLED : UploadStatus.FAILED
					for (const entry of entries.values()) {
						if (entry.status === 'queued') {
							const detail = { ...entry, status: cancelled ? 'cancelled' : 'blocked' }
							this.eta.dispatchEvent(new CustomEvent('upload-batch-entry', { detail }))
						}
					}
					reject(error)
				} finally {
					this.finishUploadBatch(batchUpload)
					this._notifyAll(batchUpload)
					this.eta.dispatchEvent(new CustomEvent('upload-batch-complete', { detail: { batchId } }))
				}
			}
			void settle()
		})
	}

	private async createDirectory(folderPath: string, directory: Directory, client: WebDAVClient, batch: Batch) {
		const rootPath = `${batch.root.replace(/\/$/, '')}/${folderPath.replace(/^\//, '')}`
		const currentUpload = new Upload(rootPath, false, 0, directory)
		this._uploadQueue.push(currentUpload)
		const signal = AbortSignal.any([batch.abort.signal, currentUpload.signal])
		try {
			await enqueueUploadRequest(this._jobQueue, signal, async () => {
				currentUpload.status = UploadStatus.UPLOADING
				try {
					await client.createDirectory(folderPath, { signal })
				} catch (error) {
					if (uploadHttpStatus(error) !== 405) {
						throw error
					}
					// MKCOL also fails if a file occupies the requested name.
					const stat = await client.stat(folderPath, { signal })
					if (('data' in stat ? stat.data : stat).type !== 'directory') {
						throw error
					}
				}
			})
			currentUpload.status = UploadStatus.FINISHED
			return currentUpload
		} catch (error) {
			currentUpload.status = signal.aborted || isUploadCancellation(error) ? UploadStatus.CANCELLED : UploadStatus.FAILED
			throw error
		} finally {
			this._notifyAll(currentUpload)
			this.updateStats()
		}
	}

	private async uploadDirectory(destination: string, relativePath: string, directory: Directory, callback: ConflictHandler, client: WebDAVClient, batch: Batch): Promise<void> {
		const folderPath = normalize(`${destination}/${directory.name}`).replace(/\/$/, '')
		const signal = batch.abort.signal
		if (directory.readError && directory.children.length === 0) {
			// Enumeration already recorded the failure. There is no known content to upload.
			return
		}
		const children = directory.children.map((node) => ({ path: joinUploadPath(relativePath, node.name), node }))
		let selectedForUpload
		try {
			signal.throwIfAborted()
			// Calling the callback may open an interactive conflict dialog.
			selectedForUpload = await waitForUploadValue(callback(directory.children, folderPath), signal)
			if (selectedForUpload === false) {
				batch.abort.abort(new UploadCancelledError())
				throw signal.reason
			}
			signal.throwIfAborted()
		} catch (error) {
			const status = signal.aborted || isUploadCancellation(error) ? 'cancelled' : 'failed'
			if (status === 'failed') {
				batch.errors.push(error)
			}
			batch.publish(relativePath, directory, status, { error: uploadErrorMessage(error) })
			for (const { path, node } of children) {
				batch.publishTree(path, node, status === 'cancelled' ? 'cancelled' : 'blocked')
			}
			return
		}
		const selectedPaths = new Set(selectedForUpload.map((node) => joinUploadPath(relativePath, node.name)))
		for (const { path, node } of children) {
			if (!selectedPaths.has(path)) {
				batch.publishTree(path, node, 'skipped')
			}
		}
		if (selectedForUpload.length === 0 && children.length > 0) {
			if (!directory.readError) {
				batch.publish(relativePath, directory, 'skipped')
			}
			return
		}
		if (directory.name) {
			try {
				if (!directory.readError) {
					batch.publish(relativePath, directory, 'uploading')
				}
				batch.results.push(await this.createDirectory(folderPath, directory, client, batch))
				if (!directory.readError) {
					batch.publish(relativePath, directory, 'finished')
				}
			} catch (error) {
				const status = signal.aborted || isUploadCancellation(error) ? 'cancelled' : 'failed'
				if (status === 'failed') {
					batch.errors.push(error)
				}
				batch.publish(relativePath, directory, status, { error: uploadErrorMessage(error) })
				for (const node of selectedForUpload) {
					batch.publishTree(joinUploadPath(relativePath, node.name), node, status === 'cancelled' ? 'cancelled' : 'blocked')
				}
				return
			}
		}
		const childrenResults = await Promise.allSettled(selectedForUpload.map(async (node) => {
			const path = joinUploadPath(relativePath, node.name)
			batch.publishTree(path, node, 'queued')
			if (signal.aborted) {
				batch.publishTree(path, node, 'cancelled')
				return
			}
			if (node instanceof Directory) {
				await this.uploadDirectory(folderPath, path, node, callback, client, batch)
				return
			}
			try {
				const upload = this.upload(joinUploadPath(folderPath, node.name), node, batch.root, undefined, ({ status, ...progress }) => {
					batch.publish(path, node, status, progress)
				}, { batchId: batch.batchId, path })
				const cancel = () => upload.cancel()
				signal.addEventListener('abort', cancel, { once: true })
				try {
					batch.results.push(await upload)
				} finally {
					signal.removeEventListener('abort', cancel)
				}
			} catch (error) {
				const cancelled = isUploadCancellation(error)
				if (!cancelled) {
					batch.errors.push(error)
				}
				batch.publish(path, node, cancelled ? 'cancelled' : 'failed', { error: uploadErrorMessage(error) })
			}
		}))
		for (const result of childrenResults) {
			if (result.status === 'rejected') {
				batch.errors.push(result.reason)
			}
		}
	}

	private finishUploadBatch(marker: Upload) {
		const index = this._uploadQueue.indexOf(marker)
		if (index >= 0) {
			this._uploadQueue.splice(index, 1)
		}
		this.updateStats()
		this.resetWhenIdle()
	}

	private resetWhenIdle() {
		void this._jobQueue.onIdle().then(() => {
			if (this._jobQueue.pending === 0 && this._jobQueue.size === 0 && !this._uploadQueue.some((upload) => upload.status < UploadStatus.FINISHED)) {
				this.reset()
			}
		})
	}

	/**
	 * Upload a file to the given path
	 *
	 * @param destination the destination path relative to the root folder. e.g. /foo/bar.txt
	 * @param fileHandle the file to upload
	 * @param root the root folder to upload to
	 * @param retries number of retries
	 * @param onProgress Receives transfer and assembly progress.
	 * @param batchEntry Identifies this file in a batch.
	 */
	upload(destination: string, fileHandle: File | FileSystemFileEntry, root?: string, retries = 5, onProgress?: (progress: UploadProgress) => void, batchEntry?: Pick<UploadBatchEntry, 'batchId' | 'path'>): PCancelable<Upload> {
		root = root || this.root
		const destinationPath = `${root.replace(/\/$/, '')}/${destination.replace(/^\//, '')}`
		const { origin } = new URL(destinationPath)
		const encodedDestinationFile = origin + encodePath(destinationPath.slice(origin.length))
		const abort = new AbortController()
		const signal = abort.signal
		const headers = this.customHeaders
		this.eta.resume()
		return new PCancelable((resolve, reject, onCancel) => {
			let upload: Upload
			let tempUrl: string | undefined
			let phase: UploadBatchStatus = 'queued'
			onCancel.shouldReject = false
			onCancel(() => {
				if (phase !== 'assembling') {
					abort.abort(new UploadCancelledError())
				}
			})
			const report = (status: UploadBatchStatus, error?: unknown) => {
				phase = status
				try {
					onProgress?.({ status, uploaded: upload?.uploaded ?? 0, error: error === undefined ? undefined : uploadErrorMessage(error) })
				} catch (observerError) {
					logger.warn('Could not notify upload observer', { error: observerError })
				}
			}
			const run = async () => {
				const file = isFileSystemFileEntry(fileHandle)
					? await readFileEntry(fileHandle, signal)
					: fileHandle
				signal.throwIfAborted()
				const supportsPublicChunking = (getCapabilities() as { dav?: { public_shares_chunking?: boolean } }).dav?.public_shares_chunking ?? false
				const maxChunkSize = getMaxChunksSize(file.size)
				const chunked = (!this._isPublic || supportsPublicChunking) && maxChunkSize > 0 && file.size >= maxChunkSize
				upload = new Upload(destinationPath, chunked, file.size, file, true)
				upload.batchEntry = batchEntry
				this._uploadQueue.push(upload)
				upload.signal.addEventListener('abort', () => {
					if (phase !== 'assembling') {
						abort.abort(new UploadCancelledError())
					}
				}, { once: true })
				this.updateStats()
				const fileHeaders = { ...headers, ...this._mtimeHeader(file) }
				if (chunked) {
					await enqueueUploadRequest(this._jobQueue, signal, () => {
						signal.throwIfAborted()
						report('uploading')
						tempUrl = getChunkWorkspaceUrl(this._isPublic)
						let uncertainRetry = false
						return initChunkWorkspace(encodedDestinationFile, retries, this._isPublic, headers, tempUrl, signal, () => {
							uncertainRetry = true
						}).catch((error: unknown) => {
							const status = uploadHttpStatus(error)
							// A definitive rejection on the first attempt created no workspace.
							if (!uncertainRetry && status !== undefined && ((status >= 400 && status < 500 && status !== 408) || status === 507)) {
								tempUrl = undefined
							}
							throw error
						})
					})
					const chunkAbort = new AbortController()
					const chunkSignal = AbortSignal.any([signal, chunkAbort.signal])
					const retrying = new Set<number>()
					const chunkUploads: Promise<unknown>[] = []
					let failure: unknown
					for (let chunk = 0; chunk < upload.chunks; chunk++) {
						chunkUploads.push(enqueueUploadRequest(this._jobQueue, chunkSignal, async () => {
							chunkSignal.throwIfAborted()
							const start = chunk * maxChunkSize
							const length = Math.min(maxChunkSize, file.size - start)
							let transferred = 0
							const uploadPhase = () => retrying.size > 0 ? 'retrying' : 'uploading'
							try {
								await uploadData(`${tempUrl}/${chunk + 1}`, () => getChunk(file, start, maxChunkSize), {
									signal: chunkSignal,
									destinationFile: encodedDestinationFile,
									retries,
									onUploadProgress: ({ bytes }) => {
										if (chunkSignal.aborted) {
											return
										}
										retrying.delete(chunk)
										const delta = bytes * 0.9
										transferred += delta
										upload.uploaded += delta
										this.updateStats()
										report(uploadPhase())
									},
									onUploadRetry: () => {
										if (chunkSignal.aborted) {
											return
										}
										retrying.add(chunk)
										upload.uploaded -= transferred
										transferred = 0
										this.updateStats()
										report('retrying')
									},
									headers: { ...fileHeaders, 'OC-Total-Length': file.size, 'Content-Type': 'application/octet-stream' },
								})
								if (chunkSignal.aborted) {
									return
								}
								retrying.delete(chunk)
								upload.uploaded += length - transferred
								this.updateStats()
								report(uploadPhase())
							} catch (error) {
								if (!chunkSignal.aborted) {
									failure = error
									chunkAbort.abort(error)
								}
								throw error
							}
						}))
					}
					const results = await Promise.allSettled(chunkUploads)
					signal.throwIfAborted()
					const rejected = results.find((result) => result.status === 'rejected')
					if (rejected) {
						throw failure ?? rejected.reason
					}
					await enqueueUploadRequest(this._jobQueue, signal, async () => {
						signal.throwIfAborted()
						upload.status = UploadStatus.ASSEMBLING
						this.updateStats()
						report('assembling')
						upload.response = await axios.request({
							method: 'MOVE',
							url: `${tempUrl}/.file`,
							headers: { ...fileHeaders, 'OC-Total-Length': file.size, Destination: encodedDestinationFile },
						})
					})
				} else {
					await enqueueUploadRequest(this._jobQueue, signal, async () => {
						signal.throwIfAborted()
						report('uploading')
						upload.response = await uploadData(encodedDestinationFile, () => getChunk(file, 0, file.size), {
							signal,
							retries,
							onUploadProgress: ({ bytes }) => {
								if (signal.aborted) {
									return
								}
								upload.uploaded += bytes * 0.9
								this.updateStats()
								report('uploading')
							},
							onUploadRetry: () => {
								if (signal.aborted) {
									return
								}
								upload.uploaded = 0
								this.updateStats()
								report('retrying')
							},
							headers: { ...fileHeaders, 'Content-Type': file.type },
						})
					})
				}
				upload.uploaded = file.size
				upload.status = UploadStatus.FINISHED
				report('finished')
				return upload
			}
			const settle = async () => {
				try {
					resolve(await run())
				} catch (error) {
					const cancelled = signal.aborted || isUploadCancellation(error)
					if (upload) {
						if ((error as AxiosError)?.response) {
							upload.response = (error as AxiosError).response as AxiosResponse
						}
						upload.status = cancelled ? UploadStatus.CANCELLED : UploadStatus.FAILED
					}
					if (tempUrl) {
						try {
							await axios.request({ method: 'DELETE', url: tempUrl, headers })
						} catch (cleanupError) {
							logger.debug('Could not clean up temporary upload workspace', { error: cleanupError, url: tempUrl })
						}
					}
					report(cancelled ? 'cancelled' : 'failed', error)
					reject(cancelled ? new UploadCancelledError(error) : error)
				} finally {
					if (upload) {
						this._notifyAll(upload)
					}
					this.updateStats()
					this.resetWhenIdle()
				}
			}
			void settle()
		})
	}

	/**
	 * Create modification time headers if valid value is available.
	 * It can be invalid on Android devices if SD cards with NTFS / FAT are used,
	 * as those files might use the NT epoch for time so the value will be negative.
	 *
	 * @param file The file to upload
	 */
	private _mtimeHeader(file: File): { 'X-OC-Mtime'?: number } {
		const mtime = Math.floor(file.lastModified / 1000)
		if (mtime > 0) {
			return { 'X-OC-Mtime': mtime }
		}
		return {}
	}
}
