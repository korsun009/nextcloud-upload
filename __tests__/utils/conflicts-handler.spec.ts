/**
 * SPDX-FileCopyrightText: 2024 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it, vi, beforeEach } from 'vitest'
import { UploadCancelledError } from '../../lib/errors/UploadCancelledError.ts'
import { uploadConflictHandler } from '../../lib/dialogs/utils/uploadConflictHandler.ts'
import { InvalidFilenameError, InvalidFilenameErrorReason, File as NcFile } from '@nextcloud/files'

const validateFilename = vi.hoisted(() => vi.fn(() => true))
const openConflictPicker = vi.hoisted(() => vi.fn())
const showInvalidFilenameDialog = vi.hoisted(() => vi.fn())

vi.mock('../../lib/dialogs/openConflictPicker.ts', () => ({ openConflictPicker }))
vi.mock('../../lib/dialogs/utils/dialog.ts', () => ({ showInvalidFilenameDialog }))
vi.mock('@nextcloud/files', async (getModule) => {
	const original = await getModule()
	return {
		// @ts-expect-error inferred types
		...original,
		validateFilename,
	}
})

describe('uploadConflictHandler', () => {
	const callback = vi.fn()
	const handler = uploadConflictHandler(callback)

	const file1 = new File([], 'image.jpg')
	const ncFile1 = new NcFile({ owner: 'test', source: 'http://example.com/remote.php/dav/files/test/image.jpg', mime: 'image/jpeg' })
	const file2 = new File([], 'document.md')
	const ncFile2 = new NcFile({ owner: 'test', source: 'http://example.com/remote.php/dav/files/test/document.md', mime: 'text/plain' })

	beforeEach(() => {
		vi.resetAllMocks()
		callback.mockRestore()
	})

	it('preserves listing failures and allows a missing new subdirectory', async () => {
		const denied = Object.assign(new Error('permission denied'), { status: 403 })
		callback.mockRejectedValueOnce(denied)
		await expect(handler([file1], 'shared')).rejects.toBe(denied)
		callback.mockRejectedValueOnce({ response: { status: 404 } })
		await expect(handler([file1], 'new')).resolves.toEqual([file1])
	})

	it('distinguishes a dismissed conflict dialog from a failed dialog', async () => {
		callback.mockResolvedValue([ncFile1])
		openConflictPicker.mockRejectedValueOnce(new UploadCancelledError())
		await expect(handler([file1], '/')).resolves.toBe(false)
		const error = new Error('failed to load the dialog')
		openConflictPicker.mockRejectedValueOnce(error)
		await expect(handler([file1], '/')).rejects.toBe(error)
	})

	it('no conflicts on single file', async () => {
		callback.mockImplementationOnce(async () => [])
		const result = await handler([file1], '/')

		expect(callback).toBeCalledTimes(1)
		expect(callback).toBeCalledWith('/')

		expect(validateFilename).toBeCalledWith('image.jpg')
		expect(result).toEqual([file1])
	})

	it('conflicts on files - select new', async () => {
		callback.mockImplementationOnce(async () => [
			ncFile1,
			ncFile2,
		])
		openConflictPicker.mockImplementationOnce(() => ({
			selected: [file1, file2],
			renamed: [],
		}))
		const result = await handler([file1, file2], '/')

		expect(callback).toBeCalledTimes(1)
		expect(callback).toBeCalledWith('/')

		expect(result).toEqual([file1, file2])
	})

	it('conflicts on files - select one new', async () => {
		callback.mockImplementationOnce(async () => [
			ncFile1,
			ncFile2,
		])
		openConflictPicker.mockImplementationOnce(() => ({
			selected: [file1],
			renamed: [],
		}))
		const result = await handler([file1, file2], '/')

		expect(callback).toBeCalledTimes(1)
		expect(callback).toBeCalledWith('/')

		expect(result).toEqual([file1])
	})

	it('conflicts on files - rename', async () => {
		const renamedFile = new File([], 'image new name.jpg')

		callback.mockImplementationOnce(async () => [
			new NcFile({ owner: 'test', source: 'http://example.com/remote.php/dav/files/test/image.jpg', mime: 'image/jpeg' }),
		])
		openConflictPicker.mockImplementationOnce(() => ({
			selected: [],
			renamed: [renamedFile],
		}))

		const result = await handler([file1, file2], '/')

		expect(callback).toBeCalledTimes(1)
		expect(callback).toBeCalledWith('/')

		expect(result).toEqual([renamedFile, file2])
	})

	it('reserves non-conflicting incoming names when keeping both versions', async () => {
		const sibling = new File([], 'image (1).jpg')
		callback.mockResolvedValueOnce([ncFile1])
		openConflictPicker.mockResolvedValueOnce({ selected: [file1], renamed: [] })
		await handler([file1, sibling], '/')
		expect(openConflictPicker).toHaveBeenCalledWith('/', [file1], [ncFile1], {
			recursive: true, reservedNames: ['image.jpg', 'image (1).jpg'],
		})
	})

	it('reserves existing and newly assigned names during invalid-name correction', async () => {
		const invalid = [new File([], '#a.jpg'), new File([], '#b.jpg')]
		const taken = new File([], 'image (1).jpg')
		callback.mockResolvedValueOnce([ncFile1])
		validateFilename.mockImplementation((filename) => {
			if (String(filename).startsWith('#')) {
				throw new InvalidFilenameError({ filename: String(filename), reason: InvalidFilenameErrorReason.Character, segment: '#' })
			}
			return true
		})
		showInvalidFilenameDialog.mockResolvedValue('image.jpg')
		const result = await handler([...invalid, taken], '/')
		expect(result && result.map(({ name }) => name)).toEqual(['image (2).jpg', 'image (3).jpg', 'image (1).jpg'])
	})

	it('invalid filename - skip', async () => {
		const invalidFilename = new File([], '#some file.jpg')
		const exception = new InvalidFilenameError({ filename: invalidFilename.name, reason: InvalidFilenameErrorReason.Character, segment: '#' })

		callback.mockImplementationOnce(async () => [])
		validateFilename.mockImplementationOnce(() => {
			throw exception
		})
		showInvalidFilenameDialog.mockImplementationOnce(() => false)
		const result = await handler([invalidFilename], '/')

		expect(callback).toBeCalledTimes(1)
		expect(callback).toBeCalledWith('/')
		expect(validateFilename).toBeCalledTimes(1)
		expect(validateFilename).toBeCalledWith(invalidFilename.name)
		expect(showInvalidFilenameDialog).toBeCalledTimes(1)
		expect(showInvalidFilenameDialog).toBeCalledWith(exception)

		expect(result).toHaveLength(0)
	})

	it('invalid filename - rename', async () => {
		const invalidFilename = new File(['CONTENT'], '#some file.jpg')
		const exception = new InvalidFilenameError({ filename: invalidFilename.name, reason: InvalidFilenameErrorReason.Character, segment: '#' })

		callback.mockImplementationOnce(async () => [])
		validateFilename.mockImplementationOnce(() => {
			throw exception
		})
		showInvalidFilenameDialog.mockImplementationOnce(() => 'valid filename.jpg')
		const result = await handler([invalidFilename], '/')

		expect(callback).toBeCalledTimes(1)
		expect(callback).toBeCalledWith('/')
		expect(validateFilename).toBeCalledTimes(1)
		expect(validateFilename).toBeCalledWith('#some file.jpg')
		expect(showInvalidFilenameDialog).toBeCalledTimes(1)
		expect(showInvalidFilenameDialog).toBeCalledWith(exception)

		expect(result).toEqual([new File(['CONTENT'], 'valid filename.jpg')])
	})
})
