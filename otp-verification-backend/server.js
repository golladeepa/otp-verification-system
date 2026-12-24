
require('dotenv').config();

const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const crypto = require('crypto');

const app = express();

const PORT = process.env.PORT || 5000;

const JWT_SECRET = process.env.JWT_SECRET;
const BREVO_API_KEY = process.env.BREVO_API_KEY;

const EMAIL_USER = process.env.EMAIL_USER;
const EMAIL_SENDER_NAME =
  process.env.EMAIL_SENDER_NAME || 'GollaDeepaProject';

// Check required environment variables
if (!JWT_SECRET) {
  console.error('❌ Missing JWT_SECRET');
  process.exit(1);
}

if (!BREVO_API_KEY) {
  console.error('❌ Missing BREVO_API_KEY');
  process.exit(1);
}

if (!EMAIL_USER) {
  console.error('❌ Missing EMAIL_USER');
  process.exit(1);
}

// Middleware
app.use(cors({
  origin: process.env.CLIENT_URL || '*'
}));

app.use(express.json());

// SQLite database connection
const db = new sqlite3.Database('./auth.db', (err) => {
  if (err) {
    console.error('❌ Database connection failed:', err.message);
  } else {
    console.log('✅ Connected to SQLite database');
  }
});

// Create users table
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      mobile TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      verified INTEGER DEFAULT 0,
      otp TEXT,
      otp_expiry TEXT,
      otp_digits INTEGER DEFAULT 6
    )
  `);
});

// Generate secure OTP
function generateOTP(length = 6) {
  let otp = '';

  for (let i = 0; i < length; i++) {
    otp += crypto.randomInt(0, 10).toString();
  }

  return otp;
}

// Send OTP using Brevo
async function sendOTPEmail(email, otp) {
  const response = await fetch(
    'https://api.brevo.com/v3/smtp/email',
    {
      method: 'POST',

      headers: {
        'api-key': BREVO_API_KEY,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },

      body: JSON.stringify({
        sender: {
          name: EMAIL_SENDER_NAME,
          email: EMAIL_USER
        },

        to: [
          {
            email: email
          }
        ],

        subject: 'Your OTP Verification Code',

        htmlContent: `
          <div style="font-family: Arial; padding: 20px;">
            <h2>OTP Verification</h2>

            <p>Your OTP verification code is:</p>

            <h1 style="color: #2563eb;">
              ${otp}
            </h1>

            <p>This OTP is valid for 10 minutes.</p>

            <p>Please do not share this code with anyone.</p>
          </div>
        `
      })
    }
  );

  const responseText = await response.text();

  if (!response.ok) {
    console.error(
      `❌ Brevo error ${response.status}:`,
      responseText
    );

    throw new Error('Email delivery failed');
  }

  console.log('✅ OTP email accepted by Brevo');

  return responseText;
}

// Register endpoint
app.post('/register', async (req, res) => {
  const { email, password, mobile, otpDigits = 6 } = req.body;

  if (!email || !password || !mobile) {
    return res.status(400).json({
      message: 'Email, password, and mobile are required'
    });
  }

  if (![4, 6, 8].includes(Number(otpDigits))) {
    return res.status(400).json({
      message: 'OTP length must be 4, 6, or 8 digits'
    });
  }

  try {
    const normalizedEmail = email.trim().toLowerCase();

    const hashedPassword = await bcrypt.hash(password, 10);

    db.run(
      `INSERT INTO users
       (email, password, mobile, otp_digits)
       VALUES (?, ?, ?, ?)`,

      [
        normalizedEmail,
        hashedPassword,
        mobile,
        Number(otpDigits)
      ],

      function (err) {
        if (err) {
          if (err.code === 'SQLITE_CONSTRAINT') {
            return res.status(400).json({
              message: 'Email or mobile already exists'
            });
          }

          console.error('Registration database error:', err.message);

          return res.status(500).json({
            message: 'Registration failed'
          });
        }

        return res.status(201).json({
          message: 'Registered successfully. Please login.'
        });
      }
    );

  } catch (error) {
    console.error('Registration error:', error.message);

    return res.status(500).json({
      message: 'Server error'
    });
  }
});

// Login endpoint - sends OTP
app.post('/login', (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({
      message: 'Email and password are required'
    });
  }

  const normalizedEmail = email.trim().toLowerCase();

  db.get(
    'SELECT * FROM users WHERE email = ?',
    [normalizedEmail],

    async (err, user) => {
      if (err) {
        console.error('Login database error:', err.message);

        return res.status(500).json({
          message: 'Server error'
        });
      }

      if (!user) {
        return res.status(401).json({
          message: 'Invalid credentials'
        });
      }

      try {
        const isMatch = await bcrypt.compare(
          password,
          user.password
        );

        if (!isMatch) {
          return res.status(401).json({
            message: 'Invalid credentials'
          });
        }

        const otpLength = user.otp_digits || 6;

        const otp = generateOTP(otpLength);

        const otpExpiry = new Date(
          Date.now() + 10 * 60 * 1000
        ).toISOString();

        db.run(
          'UPDATE users SET otp = ?, otp_expiry = ? WHERE id = ?',

          [otp, otpExpiry, user.id],

          async function (updateError) {
            if (updateError) {
              console.error(
                'OTP database update error:',
                updateError.message
              );

              return res.status(500).json({
                message: 'Failed to update OTP'
              });
            }

            try {
              await sendOTPEmail(normalizedEmail, otp);

              return res.json({
                message: 'OTP sent to your email'
              });

            } catch (emailError) {
              console.error(
                'OTP email error:',
                emailError.message
              );

              return res.status(500).json({
                message: 'Failed to send OTP email'
              });
            }
          }
        );

      } catch (error) {
        console.error('Login error:', error.message);

        return res.status(500).json({
          message: 'Login failed'
        });
      }
    }
  );
});

// OTP verification endpoint
app.post('/verify-otp', (req, res) => {
  const { email, otp } = req.body;

  if (!email || !otp) {
    return res.status(400).json({
      message: 'Email and OTP are required'
    });
  }

  const normalizedEmail = email.trim().toLowerCase();

  db.get(
    'SELECT * FROM users WHERE email = ?',
    [normalizedEmail],

    (err, user) => {
      if (err || !user) {
        return res.status(401).json({
          message: 'User not found'
        });
      }

      const now = new Date();

      const expiry = new Date(user.otp_expiry);

      if (
        !user.otp ||
        user.otp !== String(otp) ||
        !user.otp_expiry ||
        now > expiry
      ) {
        return res.status(401).json({
          message: 'Invalid or expired OTP'
        });
      }

      db.run(
        `UPDATE users
         SET verified = 1,
             otp = NULL,
             otp_expiry = NULL
         WHERE id = ?`,

        [user.id],

        (updateError) => {
          if (updateError) {
            console.error(
              'Verification update error:',
              updateError.message
            );

            return res.status(500).json({
              message: 'Verification failed'
            });
          }

          const token = jwt.sign(
            {
              id: user.id,
              email: user.email
            },

            JWT_SECRET,

            {
              expiresIn: '1h'
            }
          );

          return res.json({
            message: 'OTP verified successfully',
            token
          });
        }
      );
    }
  );
});

// Protected route
app.get('/protected', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];

  if (!token) {
    return res.status(401).json({
      message: 'No token provided'
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);

    return res.json({
      message: 'Access granted',
      user: decoded
    });

  } catch (error) {
    return res.status(401).json({
      message: 'Invalid token'
    });
  }
});

// Health check endpoint
app.get('/', (req, res) => {
  res.json({
    message: 'OTP Verification Backend is running'
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
