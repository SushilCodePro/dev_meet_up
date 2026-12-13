
import 'dotenv/config';
import Redis from 'ioredis';

const host = process.env.REDIS_HOST;
const port = Number(process.env.REDIS_PORT || 6379);

console.log(`BullMQ Redis target: ${host}:${port}`);

const redisConnection = new Redis({
    host,
    port,
    username: process.env.REDIS_USER || 'default',
    password: process.env.REDIS_PASS,
    // tls: {},
    maxRetriesPerRequest: null,

    retryStrategy: (times) => {
        return Math.min(times * 500, 3000);
    },

    enableOfflineQueue: true
});

redisConnection.on('connect', () => {
    console.log('BullMQ connected to Redis Cloud successfully');
});

redisConnection.on('error', (err) => {
    console.error('BullMQ Redis Error:', err.message);
});

export default redisConnection;
