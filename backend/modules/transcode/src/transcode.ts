import './env'
import * as path from 'path'
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { Redis } from 'ioredis'
import { prisma } from '../../../src/lib/prisma'
import ffmpeg from 'fluent-ffmpeg'
ffmpeg.setFfmpegPath('/opt/homebrew/bin/ffmpeg') 
import fs from 'fs'
import { Readable } from 'stream'


let _redis: Redis | null = null
let _s3: S3Client | null = null

function getRedis(): Redis {
  if (!_redis) {
    _redis = new Redis({
      host: process.env.REDIS_HOST || '127.0.0.1',
      port: Number(process.env.REDIS_PORT) || 6379,
    })
  }
  return _redis
}

function getS3(): S3Client {
  if (!_s3) {
    _s3 = new S3Client({
      region: 'auto',
      endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      },
       sha256: undefined
    })
  }
  return _s3
}

console.log('transcoder worker started')

type TranscodeJob = {
  videoId: number;
  rawURL: string;
  userId: number
}


const RENDITIONS = [
  { name: '360p',  resolution: '640x360',  videoBitrate: '800k',  audioBitrate: '96k'  },
  { name: '720p',  resolution: '1280x720', videoBitrate: '2500k', audioBitrate: '128k' },
  { name: '1080p', resolution: '1920x1080',videoBitrate: '5000k', audioBitrate: '192k' },
]

async function downloadFromR2(key: string, destPath: string): Promise<void> {

    console.log('S3 Config:', {
    accountId: process.env.R2_ACCOUNT_ID,
    bucket: process.env.R2_BUCKET_NAME,
    accessKey: process.env.R2_ACCESS_KEY_ID?.slice(0, 6) + '...', 
    key: key
  })

  const command = new GetObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME,
    Key: key,
  })
  const response = await getS3().send(command)
  const stream = response.Body as Readable
  await new Promise<void>((resolve, reject) => {
    const writer = fs.createWriteStream(destPath)
    stream.pipe(writer)
    writer.on('finish', resolve)
    writer.on('error', reject)
  })
}

async function uploadToR2(localPath: string, r2Key: string, contentType = 'application/octet-stream') {
  const fileBuffer = fs.readFileSync(localPath)
  await getS3().send(new PutObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME,
    Key: r2Key,
    Body: fileBuffer,
    ContentType: contentType,
  }))
}

async function transcodeToHLS(inputPath: string, outputDir: string, videoId: number): Promise<string[]> {
  fs.mkdirSync(outputDir, { recursive: true })

  const masterLines: string[] = ['#EXTM3U', '#EXT-X-VERSION:3']
  const uploadedKeys: string[] = []

  for (const rendition of RENDITIONS) {
    const renditionDir = path.join(outputDir, rendition.name)
    fs.mkdirSync(renditionDir, { recursive: true })

    const playlistPath = path.join(renditionDir, 'index.m3u8')
    const segmentPattern = path.join(renditionDir, 'segment%03d.ts')

    await new Promise<void>((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions([
          `-vf scale=${rendition.resolution}`,
          `-c:v libx264`,
          `-b:v ${rendition.videoBitrate}`,
          `-c:a aac`,
          `-b:a ${rendition.audioBitrate}`,
          `-f hls`,
          `-hls_time 6`,
          `-hls_list_size 0`,
          `-hls_segment_filename ${segmentPattern}`,
        ])
        .output(playlistPath)
        .on('start', () => console.log(`[${rendition.name}] Starting...`))
        .on('progress', (p) => process.stdout.write(`\r [${rendition.name}] ${Math.floor(p.percent ?? 0)}%`))
        .on('end', () => { console.log(`\n[${rendition.name}] Done`); resolve() })
        .on('error', (err) => { console.error(`[${rendition.name}] Error:`, err); reject(err) })
        .run()
    })


    const files = fs.readdirSync(renditionDir)
    for (const file of files) {
      const localFile = path.join(renditionDir, file)
      const r2Key = `processed/${videoId}/${rendition.name}/${file}`
      const contentType = file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t'
      await uploadToR2(localFile, r2Key, contentType)
      uploadedKeys.push(r2Key)
    }

    masterLines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${parseInt(rendition.videoBitrate) * 1000},RESOLUTION=${rendition.resolution}`)
    masterLines.push(`${rendition.name}/index.m3u8`)
  }


  const masterPath = path.join(outputDir, 'master.m3u8')
  fs.writeFileSync(masterPath, masterLines.join('\n'))
  const masterKey = `processed/${videoId}/master.m3u8`
  await uploadToR2(masterPath, masterKey, 'application/vnd.apple.mpegurl')
  uploadedKeys.push(masterKey)

  return uploadedKeys
}

async function processJob(job: TranscodeJob) {
  const tmpDir = path.join(__dirname, '../../../temp', `transcode-${job.videoId}`) 
  const inputPath = path.join(tmpDir, 'input.mp4')
  const outputDir = path.join(tmpDir, 'output')

  try {
    fs.mkdirSync(tmpDir, { recursive: true })

    console.log(`Downloading raw video: ${job.rawURL}`)
    await downloadFromR2(job.rawURL, inputPath)
    console.log('Download complete')

    console.log('Transcoding...')
    await transcodeToHLS(inputPath, outputDir, job.videoId)

    const masterKey = `processed/${job.videoId}/master.m3u8`
    await prisma.video.update({
      where: { id: job.videoId },
      data: {
        tranURL: masterKey,
        status: true,
      }
    })

    console.log(`Video ${job.videoId} transcoded and ready`)
  } catch (err) {
    console.error(`Failed to transcode video ${job.videoId}:`, err)
    await prisma.video.update({
      where: { id: job.videoId },
      data: { status: false }
    }).catch(() => {})
  } finally {
  
    console.log('Cleaned up temp files')
  }
}


async function start() {
    
    console.log('Endpoint:', `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`)
  console.log('Bucket:', process.env.R2_BUCKET_NAME)
  console.log('Access Key:', process.env.R2_ACCESS_KEY_ID?.slice(0, 8))

  while (true) {
    console.log("Waiting for transcode jobs...")

    const result = await getRedis().brpop("transcode:queue", 0)
    if (!result) continue

    const [, payload] = result

    try {
      const job: TranscodeJob = JSON.parse(payload)
      console.log("Transcode job received:", job)
      await processJob(job)
    } catch (error) {
      console.log("Invalid job payload:", payload)
    }
  }
}

start()