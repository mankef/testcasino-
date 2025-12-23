const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const sqlite3 = require('sqlite3').verbose();
const crypto = require('crypto');
const fetch = require('node-fetch');
const path = require('path');

// Загрузка переменных окружения
dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Инициализация базы данных
const db = new sqlite3.Database('./database.sqlite', (err) => {
    if (err) {
        console.error('Ошибка подключения к БД:', err);
    } else {
        console.log('Подключение к БД успешно');
        initializeDatabase();
    }
});

// Инициализация таблиц
function initializeDatabase() {
    db.run(`
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            telegram_id TEXT UNIQUE NOT NULL,
            username TEXT,
            balance INTEGER DEFAULT 0,
            total_deposits INTEGER DEFAULT 0,
            total_withdrawals INTEGER DEFAULT 0,
            total_wins INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS transactions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            type TEXT NOT NULL,
            amount INTEGER NOT NULL,
            status TEXT DEFAULT 'pending',
            invoice_id TEXT,
            wallet_address TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users (id)
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS game_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            bet_amount INTEGER NOT NULL,
            symbols TEXT NOT NULL,
            win_amount INTEGER DEFAULT 0,
            is_win BOOLEAN DEFAULT false,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users (id)
        )
    `);

    console.log('Таблицы базы данных инициализированы');
}

// CryptoBot API конфигурация
const CRYPTO_BOT_CONFIG = {
    API_TOKEN: process.env.CRYPTO_BOT_TOKEN,
    API_URL: 'https://pay.crypt.bot/api',
    WEBHOOK_SECRET: process.env.WEBHOOK_SECRET
};

// Валидация данных пользователя Telegram
function validateTelegramData(initData) {
    const secretKey = crypto.createHmac('sha256', 'WebAppData')
        .update(process.env.BOT_TOKEN);
    
    const data = new URLSearchParams(initData);
    const hash = data.get('hash');
    data.delete('hash');
    
    const dataCheckString = Array.from(data.entries())
        .map(([key, value]) => `${key}=${value}`)
        .sort()
        .join('\n');
    
    const calculatedHash = crypto
        .createHmac('sha256', secretKey.digest())
        .update(dataCheckString)
        .digest('hex');
    
    return calculatedHash === hash;
}

// API Routes

// Получение данных пользователя
app.get('/api/user/:telegramId', async (req, res) => {
    try {
        const { telegramId } = req.params;
        
        db.get(
            'SELECT * FROM users WHERE telegram_id = ?',
            [telegramId],
            (err, user) => {
                if (err) {
                    return res.status(500).json({ 
                        success: false, 
                        error: 'Database error' 
                    });
                }
                
                if (!user) {
                    // Создание нового пользователя
                    const username = req.query.username || 'Гость';
                    db.run(
                        'INSERT INTO users (telegram_id, username, balance) VALUES (?, ?, ?)',
                        [telegramId, username, 1000],
                        function(err) {
                            if (err) {
                                return res.status(500).json({ 
                                    success: false, 
                                    error: 'Failed to create user' 
                                });
                            }
                            
                            res.json({
                                success: true,
                                balance: 1000,
                                totalDeposits: 0,
                                totalWithdrawals: 0,
                                totalWins: 0,
                                isNew: true
                            });
                        }
                    );
                } else {
                    res.json({
                        success: true,
                        balance: user.balance,
                        totalDeposits: user.total_deposits,
                        totalWithdrawals: user.total_withdrawals,
                        totalWins: user.total_wins,
                        isNew: false
                    });
                }
            }
        );
    } catch (error) {
        console.error('Error fetching user:', error);
        res.status(500).json({ 
            success: false, 
            error: 'Internal server error' 
        });
    }
});

// Создание депозита через CryptoBot
app.post('/api/deposit/create', async (req, res) => {
    try {
        const { userId, amount, username } = req.body;
        
        if (!userId || !amount) {
            return res.status(400).json({ 
                success: false, 
                error: 'Missing required fields' 
            });
        }
        
        if (amount < 100 || amount > 50000) {
            return res.status(400).json({ 
                success: false, 
                error: 'Amount must be between 100 and 50000' 
            });
        }
        
        // Создание инвойса в CryptoBot
        const invoiceResponse = await fetch(`${CRYPTO_BOT_CONFIG.API_URL}/createInvoice`, {
            method: 'POST',
            headers: {
                'Crypto-Pay-API-Token': CRYPTO_BOT_CONFIG.API_TOKEN,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                asset: 'USDT',
                amount: amount.toString(),
                description: `Пополнение баланса для ${username || 'пользователя'} #${userId}`,
                payload: `deposit_${userId}_${Date.now()}`,
                paid_btn_name: 'openBot',
                paid_btn_url: `https://t.me/${process.env.BOT_USERNAME}`,
                allow_comments: false
            })
        });
        
        const invoiceData = await invoiceResponse.json();
        
        if (!invoiceData.ok) {
            console.error('CryptoBot API Error:', invoiceData);
            return res.status(500).json({ 
                success: false, 
                error: invoiceData.error || 'Failed to create invoice' 
            });
        }
        
        // Сохранение транзакции в БД
        const invoiceId = invoiceData.result.invoice_id;
        
        db.run(
            'INSERT INTO transactions (user_id, type, amount, invoice_id, status) VALUES ((SELECT id FROM users WHERE telegram_id = ?), ?, ?, ?, ?)',
            [userId, 'deposit', amount, invoiceId, 'pending'],
            function(err) {
                if (err) {
                    console.error('Database error:', err);
                    // Продолжаем даже при ошибке БД, так как инвойс уже создан
                }
            }
        );
        
        res.json({
            success: true,
            paymentUrl: invoiceData.result.bot_invoice_url,
            invoiceId: invoiceId
        });
        
    } catch (error) {
        console.error('Error creating deposit:', error);
        res.status(500).json({ 
            success: false, 
            error: 'Internal server error' 
        });
    }
});

// Вебхук для уведомлений от CryptoBot
app.post('/api/webhook/cryptobot', async (req, res) => {
    try {
        const signature = req.headers['crypto-pay-api-signature'];
        
        // Валидация подписи
        const expectedSignature = crypto
            .createHmac('sha256', CRYPTO_BOT_CONFIG.WEBHOOK_SECRET)
            .update(JSON.stringify(req.body))
            .digest('hex');
        
        if (signature !== expectedSignature) {
            console.error('Invalid webhook signature');
            return res.status(401).send('Invalid signature');
        }
        
        const { update_id, update_type } = req.body;
        
        if (update_type === 'invoice_paid') {
            const invoice = req.body.payload;
            
            // Извлечение данных из payload
            const payloadParts = invoice.payload.split('_');
            if (payloadParts[0] !== 'deposit') {
                return res.status(200).send('OK');
            }
            
            const userId = payloadParts[1];
            const amount = parseInt(invoice.amount);
            
            // Обновление баланса пользователя
            db.run(
                'UPDATE users SET balance = balance + ?, total_deposits = total_deposits + ? WHERE telegram_id = ?',
                [amount, amount, userId],
                function(err) {
                    if (err) {
                        console.error('Error updating balance:', err);
                    }
                    
                    // Обновление статуса транзакции
                    db.run(
                        'UPDATE transactions SET status = ? WHERE invoice_id = ?',
                        ['completed', invoice.invoice_id]
                    );
                }
            );
        }
        
        res.status(200).send('OK');
        
    } catch (error) {
        console.error('Webhook error:', error);
        res.status(500).send('Internal server error');
    }
});

// Запрос на вывод средств
app.post('/api/withdraw/request', async (req, res) => {
    try {
        const { userId, amount, wallet } = req.body;
        
        if (!userId || !amount || !wallet) {
            return res.status(400).json({ 
                success: false, 
                error: 'Missing required fields' 
            });
        }
        
        // Проверка баланса пользователя
        db.get(
            'SELECT balance FROM users WHERE telegram_id = ?',
            [userId],
            (err, user) => {
                if (err || !user) {
                    return res.status(400).json({ 
                        success: false, 
                        error: 'User not found' 
                    });
                }
                
                if (user.balance < amount) {
                    return res.status(400).json({ 
                        success: false, 
                        error: 'Insufficient balance' 
                    });
                }
                
                // Расчет комиссии
                const fee = Math.floor(amount * 0.01); // 1% комиссия
                const netAmount = amount - fee;
                
                if (netAmount < 100) {
                    return res.status(400).json({ 
                        success: false, 
                        error: 'Amount after fee is too small' 
                    });
                }
                
                // Вывод через CryptoBot API
                const transferRequest = async () => {
                    try {
                        const transferResponse = await fetch(`${CRYPTO_BOT_CONFIG.API_URL}/transfer`, {
                            method: 'POST',
                            headers: {
                                'Crypto-Pay-API-Token': CRYPTO_BOT_CONFIG.API_TOKEN,
                                'Content-Type': 'application/json'
                            },
                            body: JSON.stringify({
                                user_id: userId,
                                asset: 'USDT',
                                amount: netAmount.toString(),
                                spend_id: `withdraw_${userId}_${Date.now()}`
                            })
                        });
                        
                        const transferData = await transferResponse.json();
                        
                        if (!transferData.ok) {
                            throw new Error(transferData.error || 'Transfer failed');
                        }
                        
                        // Обновление баланса пользователя
                        db.run(
                            'UPDATE users SET balance = balance - ?, total_withdrawals = total_withdrawals + ? WHERE telegram_id = ?',
                            [amount, amount, userId]
                        );
                        
                        // Сохранение транзакции
                        db.run(
                            'INSERT INTO transactions (user_id, type, amount, wallet_address, status) VALUES ((SELECT id FROM users WHERE telegram_id = ?), ?, ?, ?, ?)',
                            [userId, 'withdraw', -amount, wallet, 'completed']
                        );
                        
                        return { success: true, transferId: transferData.result.transfer_id };
                        
                    } catch (transferError) {
                        console.error('Transfer error:', transferError);
                        
                        // Сохранение транзакции как pending
                        db.run(
                            'INSERT INTO transactions (user_id, type, amount, wallet_address, status) VALUES ((SELECT id FROM users WHERE telegram_id = ?), ?, ?, ?, ?)',
                            [userId, 'withdraw', -amount, wallet, 'pending']
                        );
                        
                        return { 
                            success: false, 
                            error: 'Transfer processing. Admin will review.' 
                        };
                    }
                };
                
                const result = await transferRequest();
                res.json(result);
            }
        );
        
    } catch (error) {
        console.error('Error processing withdrawal:', error);
        res.status(500).json({ 
            success: false, 
            error: 'Internal server error' 
        });
    }
});

// Сохранение результата игры
app.post('/api/game/play', async (req, res) => {
    try {
        const { userId, bet, result } = req.body;
        
        if (!userId || !bet) {
            return res.status(400).json({ 
                success: false, 
                error: 'Missing required fields' 
            });
        }
        
        const symbols = result.slots.join(',');
        const winAmount = result.winAmount || 0;
        const isWin = result.isWin || false;
        
        // Обновление баланса
        db.run(
            'UPDATE users SET balance = balance + ? WHERE telegram_id = ?',
            [winAmount - (isWin ? 0 : bet), userId]
        );
        
        if (isWin) {
            db.run(
                'UPDATE users SET total_wins = total_wins + ? WHERE telegram_id = ?',
                [winAmount, userId]
            );
        }
        
        // Сохранение истории игры
        db.run(
            'INSERT INTO game_history (user_id, bet_amount, symbols, win_amount, is_win) VALUES ((SELECT id FROM users WHERE telegram_id = ?), ?, ?, ?, ?)',
            [userId, bet, symbols, winAmount, isWin ? 1 : 0]
        );
        
        // Сохранение транзакции
        const transactionType = isWin ? 'win' : 'bet';
        const transactionAmount = isWin ? winAmount : -bet;
        
        db.run(
            'INSERT INTO transactions (user_id, type, amount, status) VALUES ((SELECT id FROM users WHERE telegram_id = ?), ?, ?, ?)',
            [userId, transactionType, transactionAmount, 'completed']
        );
        
        res.json({ 
            success: true, 
            message: 'Game result saved' 
        });
        
    } catch (error) {
        console.error('Error saving game result:', error);
        res.status(500).json({ 
            success: false, 
            error: 'Internal server error' 
        });
    }
});

// Получение истории игр
app.get('/api/game/history/:telegramId', async (req, res) => {
    try {
        const { telegramId } = req.params;
        const { filter } = req.query;
        
        let query = `
            SELECT gh.*, 
                   datetime(gh.created_at, 'localtime') as timestamp 
            FROM game_history gh
            JOIN users u ON gh.user_id = u.id
            WHERE u.telegram_id = ?
        `;
        
        const params = [telegramId];
        
        if (filter === 'win') {
            query += ' AND gh.is_win = 1';
        } else if (filter === 'loss') {
            query += ' AND gh.is_win = 0';
        }
        
        query += ' ORDER BY gh.created_at DESC LIMIT 50';
        
        db.all(query, params, (err, rows) => {
            if (err) {
                return res.status(500).json({ 
                    success: false, 
                    error: 'Database error' 
                });
            }
            
            const history = rows.map(row => ({
                slots: row.symbols.split(','),
                bet: row.bet_amount,
                winAmount: row.win_amount,
                isWin: row.is_win === 1,
                timestamp: row.timestamp
            }));
            
            res.json({ 
                success: true, 
                history 
            });
        });
        
    } catch (error) {
        console.error('Error fetching game history:', error);
        res.status(500).json({ 
            success: false, 
            error: 'Internal server error' 
        });
    }
});

// Получение транзакций
app.get('/api/transactions/:telegramId', async (req, res) => {
    try {
        const { telegramId } = req.params;
        
        db.all(
            `SELECT t.*, 
                    datetime(t.created_at, 'localtime') as timestamp 
             FROM transactions t
             JOIN users u ON t.user_id = u.id
             WHERE u.telegram_id = ?
             ORDER BY t.created_at DESC
             LIMIT 100`,
            [telegramId],
            (err, rows) => {
                if (err) {
                    return res.status(500).json({ 
                        success: false, 
                        error: 'Database error' 
                    });
                }
                
                const transactions = rows.map(row => ({
                    type: row.type,
                    amount: row.amount,
                    status: row.status,
                    timestamp: row.timestamp,
                    walletAddress: row.wallet_address
                }));
                
                res.json({ 
                    success: true, 
                    transactions 
                });
            }
        );
        
    } catch (error) {
        console.error('Error fetching transactions:', error);
        res.status(500).json({ 
            success: false, 
            error: 'Internal server error' 
        });
    }
});

// Статус сервера
app.get('/api/status', (req, res) => {
    res.json({
        success: true,
        status: 'online',
        timestamp: new Date().toISOString(),
        version: '1.0.0'
    });
});

// Запуск сервера
app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log(`🌐 CryptoBot API: ${CRYPTO_BOT_CONFIG.API_URL}`);
    console.log(`📊 Database: ./database.sqlite`);
});

// Graceful shutdown
process.on('SIGTERM', () => {
    console.log('SIGTERM received. Closing database...');
    db.close();
    process.exit(0);
});
