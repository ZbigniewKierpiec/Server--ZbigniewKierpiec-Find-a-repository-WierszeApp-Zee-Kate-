const express = require("express");
const cors = require("cors");
const massive = require("massive");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
require("dotenv").config();

const app = express();

app.use(cors());
app.use(express.json({ limit: "10mb" }));

const isUUID = (str) => /^[0-9a-fA-F-]{36}$/.test(str);

function auth(req, res, next) {
  const header = req.headers.authorization;

  if (!header) {
    return res.status(401).json({ message: "Brak tokena" });
  }

  const [type, token] = header.split(" ");

  if (type !== "Bearer" || !token) {
    return res.status(401).json({ message: "Niepoprawny format tokena" });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ message: "Token wygasł lub jest niepoprawny" });
  }
}

async function start() {
  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("Brak DATABASE_URL w .env");
    }

    if (!process.env.JWT_SECRET) {
      throw new Error("Brak JWT_SECRET w .env");
    }

    if (!process.env.JWT_REFRESH_SECRET) {
      throw new Error("Brak JWT_REFRESH_SECRET w .env");
    }

    console.log("🔌 Connecting DB...");

    const db = await massive({
      connectionString: process.env.DATABASE_URL,
      ssl: false, // lokalny postgres
    });

    app.set("db", db);

    console.log("✅ DB connected");

    app.get("/", (req, res) => {
      res.send("API działa 🚀");
    });

    app.get("/health", (req, res) => {
      res.json({ status: "ok" });
    });

    // GET BOOK
    app.get("/api/books/:id", auth, async (req, res) => {
      const db = app.get("db");
      const { id } = req.params;
      const user_id = req.user.id;

      if (!isUUID(id)) {
        return res.status(400).json({ message: "Invalid ID" });
      }

      try {
        const book = await db.query(
          `SELECT * FROM books WHERE id = $1 AND user_id = $2`,
          [id, user_id]
        );

        if (!book.length) {
          return res.status(404).json({ message: "Nie znaleziono" });
        }

        const found = book[0];

        const pages = await db.query(
          `SELECT * FROM pages
           WHERE book_id = $1
           ORDER BY page_number ASC`,
          [id]
        );

        found.pages = pages.map((p) =>
          typeof p.content === "string" ? JSON.parse(p.content) : p.content
        );

        found.cover =
          typeof found.cover === "string" ? JSON.parse(found.cover) : found.cover;

        res.json(found);
      } catch (err) {
        console.error("❌ GET ERROR:", err);
        res.status(500).json({ message: "Błąd pobierania" });
      }
    });

    // FULL USER BOOKS
    app.get("/api/books/user/:userId/full", auth, async (req, res) => {
      const db = app.get("db");
      const { userId } = req.params;

      if (!isUUID(userId)) {
        return res.status(400).json({ message: "Invalid UUID" });
      }

      if (req.user.id !== userId) {
        return res.status(403).json({ message: "Brak dostępu" });
      }

      try {
        const books = await db.query(
          `
          SELECT b.*, COUNT(p.id) as pages_count
          FROM books b
          LEFT JOIN pages p ON p.book_id = b.id
          WHERE b.user_id = $1
          GROUP BY b.id
          ORDER BY b.updated_at DESC
          `,
          [userId]
        );

        const result = books.map((b) => ({
          ...b,
          cover: typeof b.cover === "string" ? JSON.parse(b.cover) : b.cover,
          pages_count: Number(b.pages_count),
          preview: null,
        }));

        res.json(result);
      } catch (err) {
        console.error("❌ FULL BOOKS ERROR:", err);
        res.status(500).json({ message: "Błąd" });
      }
    });

    // SAVE BOOK
    app.post("/api/books", auth, async (req, res) => {
      const db = app.get("db");

      let { id, title, cover, pages, selectedTheme } = req.body;
      const user_id = req.user.id;

      if (!id || id === "") {
        id = crypto.randomUUID();
      }

      pages = pages || [];

      try {
        await db.query("BEGIN");

        await db.query(
          `
          INSERT INTO books (id, user_id, title, cover, selected_theme, created_at, updated_at)
          VALUES ($1, $2, $3, $4::jsonb, $5, now(), now())
          ON CONFLICT (id) DO UPDATE
          SET title = $3,
              cover = $4::jsonb,
              selected_theme = $5,
              user_id = $2,
              updated_at = now()
          `,
          [id, user_id, title, JSON.stringify(cover), selectedTheme]
        );

        await db.query(`DELETE FROM pages WHERE book_id = $1`, [id]);

        for (let i = 0; i < pages.length; i++) {
          const p = pages[i];

          await db.query(
            `
            INSERT INTO pages (id, book_id, page_number, content)
            VALUES ($1, $2, $3, $4::jsonb)
            `,
            [p.id || crypto.randomUUID(), id, i, JSON.stringify(p)]
          );
        }

        await db.query("COMMIT");

        res.json({ success: true, id });
      } catch (err) {
        await db.query("ROLLBACK");
        console.error("❌ DB ERROR:", err);
        res.status(500).json({ message: "Błąd zapisu" });
      }
    });

    // REGISTER
    app.post("/api/auth/register", async (req, res) => {
      const db = app.get("db");
      const { email, password } = req.body;

      if (!email || !password) {
        return res.status(400).json({ message: "Brak danych" });
      }

      if (!email.includes("@") || password.length < 6) {
        return res.status(400).json({ message: "Niepoprawne dane" });
      }

      try {
        const hash = await bcrypt.hash(password, 10);

        const user = await db.query(
          `
          INSERT INTO users (id, email, password, created_at)
          VALUES (gen_random_uuid(), $1, $2, now())
          RETURNING id, email
          `,
          [email, hash]
        );

        res.json(user[0]);
      } catch (err) {
        if (err.code === "23505") {
          return res.status(400).json({ message: "Email już istnieje" });
        }

        console.error("❌ REGISTER ERROR:", err);
        res.status(500).json({ message: "Błąd rejestracji" });
      }
    });

    // LOGIN
    app.post("/api/auth/login", async (req, res) => {
      const db = app.get("db");
      const { email, password } = req.body;

      if (!email || !password) {
        return res.status(400).json({ message: "Brak danych" });
      }

      try {
        const users = await db.query(
          `SELECT * FROM users WHERE email = $1`,
          [email]
        );

        if (!users.length) {
          return res.status(401).json({ message: "Nie ma usera" });
        }

        const user = users[0];
        const match = await bcrypt.compare(password, user.password);

        if (!match) {
          return res.status(401).json({ message: "Złe hasło" });
        }

        const accessToken = jwt.sign(
          { id: user.id, email: user.email },
          process.env.JWT_SECRET,
          { expiresIn: "15m" }
        );

        const refreshToken = jwt.sign(
          { id: user.id },
          process.env.JWT_REFRESH_SECRET,
          { expiresIn: "7d" }
        );

        res.json({
          accessToken,
          refreshToken,
          user: {
            id: user.id,
            email: user.email,
          },
        });
      } catch (err) {
        console.error("❌ LOGIN ERROR:", err);
        res.status(500).json({ message: "Błąd logowania" });
      }
    });

    // REFRESH
    app.post("/api/auth/refresh", (req, res) => {
      const { refreshToken } = req.body;

      if (!refreshToken) {
        return res.status(401).json({ message: "Brak refresh tokena" });
      }

      try {
        const decoded = jwt.verify(
          refreshToken,
          process.env.JWT_REFRESH_SECRET
        );

        const newAccessToken = jwt.sign(
          { id: decoded.id },
          process.env.JWT_SECRET,
          { expiresIn: "15m" }
        );

        res.json({ accessToken: newAccessToken });
      } catch (err) {
        return res.status(401).json({ message: "Refresh token invalid" });
      }
    });

    // USER BOOKS
    app.get("/api/books/user/:userId", auth, async (req, res) => {
      const db = app.get("db");
      const { userId } = req.params;

      if (!isUUID(userId)) {
        return res.status(400).json({ message: "Invalid UUID" });
      }

      if (req.user.id !== userId) {
        return res.status(403).json({ message: "Brak dostępu" });
      }

      try {
        const books = await db.query(
          `SELECT * FROM books 
           WHERE user_id = $1 
           ORDER BY updated_at DESC`,
          [userId]
        );

        res.json(books);
      } catch (err) {
        console.error("❌ USER BOOKS ERROR:", err);
        res.status(500).json({ message: "Błąd", error: err.message });
      }
    });

    // DELETE BOOK
    app.delete("/api/books/:id", auth, async (req, res) => {
      const db = app.get("db");
      const { id } = req.params;
      const user_id = req.user.id;

      if (!isUUID(id)) {
        return res.status(400).json({ message: "Invalid ID" });
      }

      try {
        await db.query("BEGIN");

        await db.query(`DELETE FROM pages WHERE book_id = $1`, [id]);

        const result = await db.query(
          `DELETE FROM books
           WHERE id = $1 AND user_id = $2
           RETURNING id`,
          [id, user_id]
        );

        await db.query("COMMIT");

        if (!result.length) {
          return res
            .status(403)
            .json({ message: "Brak dostępu lub nie istnieje" });
        }

        res.json({ success: true });
      } catch (err) {
        await db.query("ROLLBACK");
        console.error("❌ DELETE ERROR:", err);
        res.status(500).json({ message: "Błąd usuwania" });
      }
    });

    app.listen(3000, () => {
      console.log("Server działa na http://localhost:3000 🚀");
    });
  } catch (err) {
    console.error("❌ START ERROR:", err);
  }
}

process.on("uncaughtException", (err) => {
  console.error("💥 UNCAUGHT EXCEPTION:", err);
});

process.on("unhandledRejection", (err) => {
  console.error("💥 UNHANDLED REJECTION:", err);
});

start();