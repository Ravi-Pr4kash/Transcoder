import  { RequestHandler, Router } from 'express'
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { Readable } from 'stream'
import { prisma } from '../../../src/lib/prisma'
import authMiddleware, { AuthenticatedRequest } from '../../user/src/middleware/authMiddleware'

const router = Router();


const s3Client = new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
    }
})

async function streamFromR2(r2Key: string): Promise<Readable> {
    const command = new GetObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: r2Key,
    })
    const response = await s3Client.send(command)

    if (!response.Body) {
        throw new Error(`No body returned for key: ${r2Key}`)
    }

    return response.Body as Readable
}


const getMasterPlaylist: RequestHandler = async (req, res) => {
    try {
        const authReq = req as AuthenticatedRequest
        const { videoId } = authReq.params

        const video = await prisma.video.findUnique({ where: { id: Number(videoId) } })

        if (!video) return res.status(404).json({ message: 'Video not found' })
        if (!video.status) return res.status(409).json({ message: 'Video is still being transcoded' })
        if (!video.tranURL) return res.status(404).json({ message: 'Transcoded URL not available' })

        const r2Key = `processed/${videoId}/master.m3u8`
        const stream = await streamFromR2(r2Key)

        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
        res.setHeader('Cache-Control', 'public, max-age=300')
        stream.pipe(res)
        stream.on('error', () => res.status(500).end())

    } catch (err) {
        console.error('Error serving master playlist:', err)
        res.status(500).json({ message: 'Failed to serve playlist' })
    }
}


const getSegment: RequestHandler = async (req, res) => {
    try {
        const authReq = req as AuthenticatedRequest
        const { videoId, rendition, file } = authReq.params

        const video = await prisma.video.findUnique({ where: { id: Number(videoId) } })

        if (!video) return res.status(404).json({ message: 'Video not found' })
        if (!video.status) return res.status(409).json({ message: 'Video is still being transcoded' })

        const r2Key = `processed/${videoId}/${rendition}/${file}`
        const stream = await streamFromR2(r2Key)

        const contentType = file.endsWith('.m3u8')
            ? 'application/vnd.apple.mpegurl'
            : 'video/mp2t'

        res.setHeader('Content-Type', contentType)
        res.setHeader('Cache-Control', 'public, max-age=86400') 
        stream.pipe(res)
        stream.on('error', () => res.status(500).end())

    } catch (err) {
        console.error('Error serving segment:', err)
        res.status(500).json({ message: 'Failed to serve segment' })
    }
}

router.get('/video/:videoId/master.m3u8', authMiddleware, getMasterPlaylist)
router.get('/video/:videoId/:rendition/:file', authMiddleware, getSegment)



export default router