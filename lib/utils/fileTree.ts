/**
 * SPDX-FileCopyrightText: 2024 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
/**
 * Helpers to generate a file tree when the File and Directory API is used (e.g. Drag and Drop or <input type="file" webkitdirectory>)
 */

import { basename } from '@nextcloud/paths'
import { isFileSystemDirectoryEntry, isFileSystemFileEntry } from './filesystem.ts'
import { joinUploadPath, waitForUploadValue } from './uploadBatch.ts'

/**
 * This is a helper class to allow building a file tree for uploading
 * It allows to create virtual directories
 */
type ReadFailure = (path: string, file: File | FileSystemEntry, error: unknown) => void

export class Directory extends File {
	readError?: unknown

	private _originalName: string
	private _path: string
	private _children: Map<string, File | this>

	constructor(path: string) {
		super([], basename(path), { type: 'httpd/unix-directory', lastModified: 0 })
		this._children = new Map()
		this._originalName = basename(path)
		this._path = path
	}

	get size(): number {
		return this.children.reduce((sum, file) => sum + file.size, 0)
	}

	get lastModified(): number {
		return this.children.reduce((latest, file) => Math.max(latest, file.lastModified), 0)
	}

	// We need this to keep track of renamed files
	get originalName(): string {
		return this._originalName
	}

	get children(): Array<File | Directory> {
		return Array.from(this._children.values())
	}

	get webkitRelativePath(): string {
		return this._path
	}

	getChild(name: string): File | Directory | null {
		return this._children.get(name) ?? null
	}

	/**
	 * Add multiple children at once
	 *
	 * @param files The files to add
	 * @param onReadError Receives a path that could not be enumerated.
	 * @param signal Aborts pending reads or queued work.
	 */
	async addChildren(files: Array<File | FileSystemEntry>, onReadError?: ReadFailure, signal?: AbortSignal): Promise<void> {
		for (const file of files) {
			signal?.throwIfAborted()
			try {
				await this.addChild(file, onReadError, signal)
			} catch (error) {
				signal?.throwIfAborted()
				if (!onReadError) {
					throw error
				}
				onReadError(joinUploadPath(this._path, file.name), file, error)
			}
		}
	}

	/**
	 * Add a child and recursively read all pages of each directory.
	 *
	 * @param file The child to add
	 * @param onReadError Receives a path that could not be enumerated.
	 * @param signal Aborts pending reads or queued work.
	 */
	async addChild(file: File | FileSystemEntry, onReadError?: ReadFailure, signal?: AbortSignal): Promise<void> {
		const rootPath = this._path && `${this._path}/`
		if (isFileSystemFileEntry(file)) {
			file = await waitForUploadValue(new Promise<File>((resolve, reject) => (file as FileSystemFileEntry).file(resolve, reject)), signal)
		} else if (isFileSystemDirectoryEntry(file)) {
			const reader = file.createReader()
			const child = new Directory(`${rootPath}${file.name}`)
			this._children.set(file.name, child)
			try {
				while (true) {
					signal?.throwIfAborted()
					const entries = await waitForUploadValue(new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject)), signal)
					if (entries.length === 0) {
						break
					}
					await child.addChildren(entries, onReadError, signal)
				}
			} catch (error) {
				signal?.throwIfAborted()
				if (!onReadError) {
					throw error
				}
				child.readError = error
				onReadError(joinUploadPath(this._path, file.name), file, error)
			}
			return
		}

		// Make Typescript calm - we ensured it is not a file system entry above.
		file = file as File

		const filePath = file.webkitRelativePath ?? file.name
		// Handle plain files
		if (!filePath.includes('/')) {
			// Direct child of the directory
			this._children.set(file.name, file)
		} else {
			// Check if file is a child
			if (!filePath.startsWith(rootPath)) {
				throw new Error(`File ${filePath} is not a child of ${this._path}`)
			}

			// If file is a child check if we need to nest it
			const relPath = filePath.slice(rootPath.length)
			const name = basename(relPath)

			if (name === relPath) {
				// It is a direct child so we can add it
				this._children.set(name, file)
			} else {
				// It is not a direct child so we need to create intermediate nodes
				const base = relPath.slice(0, relPath.indexOf('/'))
				if (this._children.has(base)) {
					// It is a grandchild so we can add it directly
					await (this._children.get(base) as Directory).addChild(file, onReadError, signal)
				} else {
					// We do not know any parent of that child
					// so we need to add a new child on the current level
					const child = new Directory(`${rootPath}${base}`)
					await child.addChild(file, onReadError, signal)
					this._children.set(base, child)
				}
			}
		}
	}
}

/**
 * Interface of the internal Directory class
 */
export type IDirectory = Pick<Directory, keyof Directory>
