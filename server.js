const express = require("express");
const cors = require("cors");
const massive = require("massive");
require("dotenv").config();
const bcrypt = require("bcrypt");
const app = express();
const jwt = require("jsonwebtoken");
app.use(cors());
app.use(express.json({ limit: "10mb" }));
const isUUID = (str) => {
  return /^[0-9a-fA-F-]{36}$/.test(str);
};
async function start() {
  const db = await massive({
    connectionString: process.env.DATABASE_URL,
  });


  app.set("db", db);

  // 🔥 TEST
  app.get("/", (req, res) => {
    res.send("API działa 🚀");
  });

  // 🔥 GET BOOK

  app.get("/api/books/:id", async (req, res) => {
    const db = app.get("db");
    const { id } = req.params;
    const { user_id } = req.query;

    if (!isUUID(id)) {
      return res.status(400).json({ message: "Invalid ID" });
    }

    if (!user_id) {
      return res.status(400).json({ message: "Brak user_id" });
    }

    try {
      const book = await db.query(
        `SELECT * FROM books WHERE id = $1 AND user_id = $2`,
        [id, user_id],
      );

      if (!book.length) {
        return res.status(404).json({ message: "Nie znaleziono" });
      }

      const found = book[0];

      const pages = await db.query(
        `SELECT * FROM pages
       WHERE book_id = $1
       ORDER BY page_number ASC`,
        [id],
      );

      found.pages = pages.map((p) =>
        typeof p.content === "string" ? JSON.parse(p.content) : p.content,
      );

      found.cover =
        typeof found.cover === "string" ? JSON.parse(found.cover) : found.cover;

      res.json(found);
    } catch (err) {
      console.error("❌ GET ERROR:", err);
      res.status(500).json({ message: "Błąd pobierania" });
    }
  });

  ////////////////////////////////////////////

  app.get("/api/books/user/:userId/full", async (req, res) => {
    const db = app.get("db");
    const { userId } = req.params;

    if (!isUUID(userId)) {
      return res.status(400).json({ message: "Invalid UUID" });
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
        [userId],
      );

      const result = books.map((b) => ({
        ...b,
        cover: typeof b.cover === "string" ? JSON.parse(b.cover) : b.cover,
        pages_count: Number(b.pages_count),
        preview: null, // 🔥 TEMP
      }));

      res.json(result);
    } catch (err) {
      console.error("❌ FULL BOOKS ERROR:", err);
      res.status(500).json({ message: "Błąd" });
    }
  });

  /////////////////////////////////////////////////

  // 🔥 SAVE BOOK (CREATE + UPDATE)

  app.post("/api/books", async (req, res) => {
    const db = app.get("db");

    let { id, title, cover, pages, selectedTheme, user_id } = req.body;

    const crypto = require("crypto");

    if (!user_id) {
      return res.status(400).json({ message: "Brak user_id" });
    }

    if (!id || id === "") {
      id = crypto.randomUUID();
    }

    pages = pages || [];

    try {
      await db.query("BEGIN"); // 🔥 TRANSAKCJA

      await db.query(
        `
      INSERT INTO books (id, user_id, title, cover, selected_theme, created_at, updated_at)
      VALUES ($1, $2, $3, $4::jsonb, $5, now(), now())
      ON CONFLICT (id) DO UPDATE
      SET title = $3,
          cover = $4::jsonb,
          selected_theme = $5,
          user_id = $2, -- 🔥 KLUCZOWE (FIX)
          updated_at = now()
      `,
        [id, user_id, title, JSON.stringify(cover), selectedTheme],
      );

      // 🔥 usuwamy stare strony
      await db.query(`DELETE FROM pages WHERE book_id = $1`, [id]);

      // 🔥 dodajemy nowe
      for (let i = 0; i < pages.length; i++) {
        const p = pages[i];

        await db.query(
          `
        INSERT INTO pages (id, book_id, page_number, content)
        VALUES ($1, $2, $3, $4::jsonb)
        `,
          [p.id || crypto.randomUUID(), id, i, JSON.stringify(p)],
        );
      }

      await db.query("COMMIT"); // 🔥 OK

      res.json({ success: true, id });
    } catch (err) {
      await db.query("ROLLBACK"); // 🔥 rollback przy błędzie

      console.error("❌ DB ERROR:", err);
      res.status(500).json({ message: "Błąd zapisu" });
    }
  });

  //////////////////////////////////////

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
        [email, hash],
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
  ////////////////login///////////////////////////
  app.post("/api/auth/login", async (req, res) => {
    const db = app.get("db");
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: "Brak danych" });
    }

    try {
      const users = await db.query(`SELECT * FROM users WHERE email = $1`, [
        email,
      ]);

      if (!users.length) {
        return res.status(401).json({ message: "Nie ma usera" });
      }

      const user = users[0];

      const match = await bcrypt.compare(password, user.password);

      if (!match) {
        return res.status(401).json({ message: "Złe hasło" });
      }

      res.json({
        id: user.id,
        email: user.email,
      });
    } catch (err) {
      console.error("❌ LOGIN ERROR:", err);
      res.status(500).json({ message: "Błąd logowania" });
    }
  });


  function auth(req, res, next) {
    const header = req.headers.authorization;

    if (!header) {
      return res.status(401).json({ message: "Brak tokena" });
    }

    const token = header.split(" ")[1];

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      req.user = decoded; // 🔥 TU MASZ usera
      next();
    } catch (err) {
      return res.status(401).json({ message: "Token niepoprawny" });
    }
  }

  ///////////////////////////////////////////////
  app.get("/api/books/user/:userId", async (req, res) => {
    const db = app.get("db");
    const { userId } = req.params;

    if (!isUUID(userId)) {
      return res.status(400).json({ message: "Invalid UUID" });
    }

    try {
      const books = await db.query(
        `SELECT * FROM books 
       WHERE user_id = $1 
       ORDER BY updated_at DESC`,
        [userId],
      );

      res.json(books);
    } catch (err) {
      console.error("❌ USER BOOKS ERROR:", err);
      res.status(500).json({ message: "Błąd", error: err.message });
    }
  });

  app.delete("/api/books/:id", async (req, res) => {
    const db = app.get("db");
    const { id } = req.params;
    const { user_id } = req.query;

    if (!isUUID(id)) {
      return res.status(400).json({ message: "Invalid ID" });
    }

    if (!user_id) {
      return res.status(400).json({ message: "Brak user_id" });
    }

    try {
      await db.query("BEGIN");

      // 🔥 usuń strony
      await db.query(`DELETE FROM pages WHERE book_id = $1`, [id]);

      // 🔥 usuń książkę TYLKO jeśli należy do usera
      const result = await db.query(
        `DELETE FROM books 
       WHERE id = $1 AND user_id = $2
       RETURNING id`,
        [id, user_id],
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

  /////////////////////////////////////////
  app.listen(3000, () => {
    console.log("Server działa na http://localhost:3000 🚀");
  });
}

start();
