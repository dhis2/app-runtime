import { FetchError } from '../../errors/FetchError'
import { LRUCache } from '../../helpers/LRUCache'
import { DataEngineConfig } from '../../types'
import { QueryAlias } from '../../types/QueryAlias'
import { parseStatus, fetchData, parseContentType } from './fetchData'

describe('networkFetch', () => {
    describe('parseContentType', () => {
        it('should pass through simple content-types', () => {
            expect(parseContentType('text/html')).toBe('text/html')
            expect(parseContentType('text/plain')).toBe('text/plain')
            expect(parseContentType('application/vnd.api+json')).toBe(
                'application/vnd.api+json'
            )
        })

        it('should strip parameters', () => {
            expect(parseContentType('text/svg+xml;charset=utf-8')).toBe(
                'text/svg+xml'
            )
            expect(parseContentType('text/html;testing123')).toBe('text/html')
        })

        it('should trim type', () => {
            expect(parseContentType('   text/xml ')).toBe('text/xml')
            expect(
                parseContentType(' application/json ; charset = utf-8')
            ).toBe('application/json')
        })

        it('should convert to lower-case', () => {
            expect(parseContentType('  Text/XML ')).toBe('text/xml')
            expect(parseContentType('application/JSON ; charset = UTF-8')).toBe(
                'application/json'
            )
        })

        it('should correctly parse application/json with charset param', () => {
            expect(parseContentType('application/json;charset=UTF-8')).toBe(
                'application/json'
            )
        })
    })

    describe('parseStatus', () => {
        it('should pass through the response for a success status code', async () => {
            const response: any = {
                status: 200,
            }
            await expect(parseStatus(response)).resolves.toBe(response)
        })

        it('should throw an access error for 401, 403 and 409 errors', async () => {
            const response401: any = {
                status: 401,
                json: async () => {
                    throw new Error()
                },
            }
            const response403: any = {
                status: 403,
                json: async () => {
                    throw new Error()
                },
            }
            const response409: any = {
                status: 409,
                json: async () => ({
                    message: 'An error occurred',
                }),
            }

            expect(parseStatus(response401)).rejects.toMatchObject({
                type: 'access',
                message: 'Unauthorized',
                details: {},
            })

            expect(parseStatus(response403)).rejects.toMatchObject({
                type: 'access',
                message: 'Forbidden',
                details: {},
            })

            expect(parseStatus(response409)).rejects.toMatchObject({
                type: 'access',
                message: 'An error occurred',
                details: {
                    message: 'An error occurred',
                },
            })
        })

        it('should throw if an unknown error occurs', () => {
            const response: any = {
                status: 500,
                statusText: 'Failed',
                json: async () => ({
                    message: 'An error occurred',
                }),
            }
            expect(parseStatus(response)).rejects.toMatchObject({
                type: 'unknown',
                message: `An unknown error occurred - Failed (500)`,
                details: {
                    message: 'An error occurred',
                },
            })
        })
    })

    const toContentTypeHeader = (type: string) => {
        if (type === 'json') {
            return 'application/json'
        }
        if (type === 'text') {
            return 'text/plain'
        }

        return 'some/other-content-type'
    }
    describe('fetchData', () => {
        const headers: Record<string, (type: string) => string> = {
            'Content-Type': (type) => toContentTypeHeader(type),
        }
        const mockFetch = jest.fn(async (url) => ({
            status: 200,
            headers: {
                get: (name: string) => headers[name]?.(url),
            },
            json: async () => ({ foo: 'bar' }),
            text: async () => 'foobar',
            blob: async () => 'blob of foobar',
        }))

        const mockRefs = {
            config: {
                baseUrl: '',
                apiVersion: 42,
            } as DataEngineConfig,
            queryAliasCache: new LRUCache<string, QueryAlias>(100),
        }
        beforeEach(() => {
            jest.clearAllMocks()
        })

        it('Should correctly parse a successful JSON response', () => {
            ;(global as any).fetch = mockFetch
            expect(fetchData('json', {}, mockRefs)).resolves.toMatchObject({
                foo: 'bar',
            })
        })

        it('Should correctly parse a successful TEXT response', () => {
            ;(global as any).fetch = mockFetch
            expect(fetchData('text', {}, mockRefs)).resolves.toBe('foobar')
        })

        it('Should correctly parse a successful BLOB response', () => {
            ;(global as any).fetch = mockFetch
            expect(fetchData('something else', {}, mockRefs)).resolves.toBe(
                'blob of foobar'
            )
        })

        it.each(['json', 'text', 'blob'])(
            'reports an abort while reading a %s body after headers arrive',
            async (type) => {
                const err = new DOMException('Cancelled', 'AbortError')
                ;(global as any).fetch = jest.fn(async () => ({
                    ...(await mockFetch(type)),
                    [type]: async () => {
                        throw err
                    },
                }))

                await expect(
                    fetchData(type, {}, mockRefs)
                ).rejects.toMatchObject({
                    type: 'aborted',
                    message: 'Aborted',
                    details: err,
                })
            }
        )

        it('recognizes a custom abort reason during a body read', async () => {
            const controller = new AbortController()
            const reason = new Error('Cancelled by caller')
            ;(global as any).fetch = jest.fn(async () => ({
                ...(await mockFetch('json')),
                json: async () => {
                    controller.abort()
                    throw reason
                },
            }))

            await expect(
                fetchData('json', { signal: controller.signal }, mockRefs)
            ).rejects.toMatchObject({ type: 'aborted', details: reason })
        })

        it('preserves JSON parsing failures when the request was not aborted', async () => {
            const err = new SyntaxError('Invalid JSON')
            ;(global as any).fetch = jest.fn(async () => ({
                ...(await mockFetch('json')),
                json: async () => {
                    throw err
                },
            }))

            await expect(fetchData('json', {}, mockRefs)).rejects.toBe(err)
        })

        it.each([401, 403, 409, 500])(
            'reports cancellation while reading an HTTP %i error body',
            async (status) => {
                const err = new DOMException('Cancelled', 'AbortError')
                ;(global as any).fetch = jest.fn(async () => ({
                    status,
                    json: async () => {
                        throw err
                    },
                }))

                await expect(
                    fetchData('failure', {}, mockRefs)
                ).rejects.toMatchObject({
                    type: 'aborted',
                    message: 'Aborted',
                    details: err,
                })
            }
        )

        it('recognizes a custom abort reason during an error body read', async () => {
            const controller = new AbortController()
            const reason = new Error('Cancelled by caller')
            ;(global as any).fetch = jest.fn(async () => ({
                status: 500,
                json: async () => {
                    controller.abort()
                    throw reason
                },
            }))

            await expect(
                fetchData('failure', { signal: controller.signal }, mockRefs)
            ).rejects.toMatchObject({ type: 'aborted', details: reason })
        })

        it('Should throw a FetchError if fetch fails', () => {
            ;(global as any).fetch = jest.fn(async () => {
                throw new Error()
            })

            expect(fetchData('failure', {}, mockRefs)).rejects.toBeInstanceOf(
                FetchError
            )
        })

        it('Should throw a network FetchError if fetch fails without aborting', async () => {
            const err = new TypeError('Failed to fetch')
            ;(global as any).fetch = jest.fn(async () => {
                throw err
            })

            await expect(
                fetchData('failure', {}, mockRefs)
            ).rejects.toMatchObject({
                type: 'network',
                message: 'An unknown network error occurred',
                details: err,
            })
        })

        it('Should throw an aborted FetchError if fetch rejects with an AbortError', async () => {
            const err = new DOMException(
                'The user aborted a request.',
                'AbortError'
            )
            ;(global as any).fetch = jest.fn(async () => {
                throw err
            })

            await expect(
                fetchData('aborted', {}, mockRefs)
            ).rejects.toMatchObject({
                type: 'aborted',
                message: 'Aborted',
                details: err,
            })
        })

        it('Should throw an aborted FetchError if the signal was aborted', async () => {
            const controller = new AbortController()
            const reason = new Error('custom abort reason')
            ;(global as any).fetch = jest.fn(async () => {
                controller.abort()
                throw reason
            })

            await expect(
                fetchData('aborted', { signal: controller.signal }, mockRefs)
            ).rejects.toMatchObject({
                type: 'aborted',
                message: 'Aborted',
                details: reason,
            })
        })
    })
})
