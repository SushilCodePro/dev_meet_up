
import 'dotenv/config';
import { createClient } from 'redis';

const client = createClient({
    username: process.env.REDIS_USER || 'default',
    password: process.env.REDIS_PASS,

    socket: {
        host: process.env.REDIS_HOST,
        port: Number(process.env.REDIS_PORT || 6379),
        // tls: true,

        reconnectStrategy: (retries) => {
            if (retries > 3) {
                return false;
            }
            return 1000;
        }
    }
});

client.on('error', (err) => {
    console.error('Redis Client Error:', err.message);
});

(async () => {
    try {
        await client.connect();
        console.log('Redis Cloud connected successfully');
    } catch (err) {
        console.error('Redis connection failed:', err.message);
    }
})();

export default client;
