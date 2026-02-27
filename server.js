// Бэкенд для Telegram Mini App
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const crypto = require('crypto');
const dotenv = require('dotenv');

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Подключение к PostgreSQL
const pool = new Pool({
    user: process.env.DB_USER || 'postgres',
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'telegram_bonus_app',
    password: process.env.DB_PASSWORD || 'your_password',
    port: process.env.DB_PORT || 5432,
});

// Telegram Bot Token (для проверки initData)
const BOT_TOKEN = process.env.BOT_TOKEN || 'YOUR_BOT_TOKEN';

/**
 * Генерация случайного кода (6-8 символов, буквы и цифры)
 */
function generateCode() {
    const length = Math.floor(Math.random() * 3) + 6; // 6-8 символов
    const characters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    let code = '';
    
    for (let i = 0; i < length; i++) {
        code += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    
    return code;
}

/**
 * Проверка данных инициализации Telegram
 */
function validateInitData(initData) {
    try {
        // Парсим initData
        const params = new URLSearchParams(initData);
        const hash = params.get('hash');
        params.delete('hash');
        
        // Сортируем параметры
        const sortedParams = Array.from(params.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => `${key}=${value}`)
            .join('\n');
        
        // Создаем секретный ключ
        const secretKey = crypto
            .createHmac('sha256', 'WebAppData')
            .update(BOT_TOKEN)
            .digest();
        
        // Вычисляем хеш
        const computedHash = crypto
            .createHmac('sha256', secretKey)
            .update(sortedParams)
            .digest('hex');
        
        return computedHash === hash;
    } catch (error) {
        console.error('Ошибка валидации initData:', error);
        return false;
    }
}

/**
 * Получение пользователя по Telegram ID
 */
async function getOrCreateUser(telegramId, firstName) {
    try {
        // Ищем существующего пользователя
        const result = await pool.query(
            'SELECT * FROM users WHERE telegram_id = $1',
            [telegramId]
        );
        
        if (result.rows.length > 0) {
            return result.rows[0];
        }
        
        // Создаем нового пользователя
        const newCode = generateCode();
        const newUser = await pool.query(
            `INSERT INTO users (telegram_id, first_name, current_code, code_expires_at) 
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL '1 minute') 
             RETURNING *`,
            [telegramId, firstName, newCode]
        );
        
        return newUser.rows[0];
    } catch (error) {
        console.error('Ошибка получения/создания пользователя:', error);
        throw error;
    }
}

/**
 * Эндпоинт для аутентификации
 */
app.post('/api/auth', async (req, res) => {
    try {
        const { initData } = req.body;
        
        if (!initData) {
            return res.status(400).json({ error: 'initData обязателен' });
        }
        
        // Валидация initData
        if (!validateInitData(initData)) {
            return res.status(401).json({ error: 'Недействительные данные' });
        }
        
        // Парсим данные пользователя из initData
        const params = new URLSearchParams(initData);
        const userData = JSON.parse(params.get('user') || '{}');
        
        if (!userData.id) {
            return res.status(400).json({ error: 'ID пользователя не найден' });
        }
        
        // Получаем или создаем пользователя
        const user = await getOrCreateUser(userData.id, userData.first_name || 'Пользователь');
        
        res.json({
            telegramId: user.telegram_id,
            firstName: user.first_name
        });
        
    } catch (error) {
        console.error('Ошибка аутентификации:', error);
        res.status(500).json({ error: 'Внутренняя ошибка сервера' });
    }
});

/**
 * Эндпоинт для получения данных пользователя
 */
app.get('/api/user/:telegramId', async (req, res) => {
    try {
        const { telegramId } = req.params;
        
        const result = await pool.query(
            `SELECT bonuses, orders_count, current_code 
             FROM users 
             WHERE telegram_id = $1`,
            [telegramId]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Пользователь не найден' });
        }
        
        const user = result.rows[0];
        
        // Проверяем, не истек ли код
        const codeResult = await pool.query(
            `SELECT code_expires_at FROM users WHERE telegram_id = $1`,
            [telegramId]
        );
        
        const expiresAt = new Date(codeResult.rows[0].code_expires_at);
        const now = new Date();
        
        // Если код истек, генерируем новый
        if (now > expiresAt) {
            const newCode = generateCode();
            await pool.query(
                `UPDATE users 
                 SET current_code = $1, code_expires_at = CURRENT_TIMESTAMP + INTERVAL '1 minute' 
                 WHERE telegram_id = $2`,
                [newCode, telegramId]
            );
            user.current_code = newCode;
        }
        
        res.json({
            bonuses: user.bonuses,
            ordersCount: user.orders_count,
            currentCode: user.current_code
        });
        
    } catch (error) {
        console.error('Ошибка получения данных пользователя:', error);
        res.status(500).json({ error: 'Внутренняя ошибка сервера' });
    }
});

/**
 * Эндпоинт для использования кода
 */
app.post('/api/use-code', async (req, res) => {
    try {
        const { telegramId, code } = req.body;
        
        if (!telegramId || !code) {
            return res.status(400).json({ error: 'telegramId и code обязательны' });
        }
        
        // Начинаем транзакцию
        const client = await pool.connect();
        
        try {
            await client.query('BEGIN');
            
            // Получаем пользователя и блокируем запись
            const userResult = await client.query(
                `SELECT id, bonuses, orders_count, current_code, code_expires_at 
                 FROM users 
                 WHERE telegram_id = $1 
                 FOR UPDATE`,
                [telegramId]
            );
            
            if (userResult.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Пользователь не найден' });
            }
            
            const user = userResult.rows[0];
            
            // Проверяем код
            if (user.current_code !== code) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Недействительный код' });
            }
            
            // Проверяем, не истек ли код
            const now = new Date();
            if (now > new Date(user.code_expires_at)) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Срок действия кода истек' });
            }
            
            // Обновляем данные пользователя
            const newBonuses = user.bonuses + 1;
            const newOrdersCount = (user.orders_count % 7) + 1;
            const newCode = generateCode();
            
            // Проверяем, применяется ли скидка (7-й заказ)
            const discountApplied = newOrdersCount === 7;
            
            await client.query(
                `UPDATE users 
                 SET bonuses = $1, 
                     orders_count = $2, 
                     current_code = $3,
                     code_expires_at = CURRENT_TIMESTAMP + INTERVAL '1 minute'
                 WHERE id = $4`,
                [newBonuses, newOrdersCount, newCode, user.id]
            );
            
            // Логируем использование кода
            await client.query(
                `INSERT INTO code_usage_log (user_id, code, discount_applied) 
                 VALUES ($1, $2, $3)`,
                [user.id, code, discountApplied]
            );
            
            await client.query('COMMIT');
            
            res.json({
                newBonuses,
                newOrdersCount,
                newCode,
                discountApplied
            });
            
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
        
    } catch (error) {
        console.error('Ошибка использования кода:', error);
        res.status(500).json({ error: 'Внутренняя ошибка сервера' });
    }
});

/**
 * Эндпоинт для обновления кода (по таймеру)
 */
app.post('/api/refresh-code', async (req, res) => {
    try {
        const { telegramId } = req.body;
        
        if (!telegramId) {
            return res.status(400).json({ error: 'telegramId обязателен' });
        }
        
        const newCode = generateCode();
        
        await pool.query(
            `UPDATE users 
             SET current_code = $1, 
                 code_expires_at = CURRENT_TIMESTAMP + INTERVAL '1 minute' 
             WHERE telegram_id = $2`,
            [newCode, telegramId]
        );
        
        res.json({ newCode });
        
    } catch (error) {
        console.error('Ошибка обновления кода:', error);
        res.status(500).json({ error: 'Внутренняя ошибка сервера' });
    }
});

// Запуск сервера
app.listen(port, () => {
    console.log(`Сервер запущен на порту ${port}`);
});