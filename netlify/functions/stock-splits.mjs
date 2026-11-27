import { handleApiRequest } from '../../server/api.mjs'

/**
 * GET /api/stock-splits
 * 一週前到約一個月後生效的美股拆股（Nasdaq 拆股行事曆），只用來提醒
 */
export default async (request) => handleApiRequest(request)

export const config = { path: '/api/stock-splits' }
