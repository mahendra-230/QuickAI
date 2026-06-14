import { GoogleGenerativeAI } from "@google/generative-ai";
import sql from "../configs/db.js";
import { clerkClient } from "@clerk/express";
import axios from "axios";
import { v2 as cloudinary } from "cloudinary";
import fs from "fs";
import pdf from 'pdf-parse/lib/pdf-parse.js';
import dotenv from "dotenv";

dotenv.config(); // Ensure .env is loaded

// Initialize Gemini client
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);



export const generateArticle = async (req, res) => {
  try {
    console.log("API KEY PRESENT:", !!process.env.GEMINI_API_KEY);

    const userId = req.auth?.userId || req.userId;
    const plan = req.plan;
    const free_usage = req.free_usage ?? 0;

    const { topic, length } = req.body;

    console.log("📥 Body:", { topic, length });
    console.log("🔐 User:", { userId, plan, free_usage });

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    if (!topic || topic.trim() === "") {
      return res.json({
        success: false,
        message: "Please provide a topic.",
      });
    }

    if (plan !== "premium" && free_usage >= 10) {
      return res.json({
        success: false,
        message: "Free usage limit reached (10 articles). Please upgrade to premium or contact support to reset your free usage.",
        free_usage,
      });
    }

  

    // ✅ Decide length → token count
    let maxOutputTokens;
    if (length === 800) maxOutputTokens = 1600; // for 500-800 words
    else if (length === 1200) maxOutputTokens = 2400; // for 800-1200 words
    else if (length === 1600) maxOutputTokens = 3000; // for 1200+ words
    else maxOutputTokens = 1600; // default

    // Hard cap
    if (maxOutputTokens > 3000) maxOutputTokens = 3000;

    const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

    // ✅ Very important: give a CLEAR instruction, not just the raw prompt
    const wordTarget = length === 800 ? "500-800" : length === 1200 ? "800-1200" : "1200+";
    const articlePrompt = `
You are a professional content writer.

Write a detailed, SEO-friendly blog article on the topic "${topic}" with approximately ${wordTarget} words.

IMPORTANT: You MUST write a complete article that reaches at least ${wordTarget.split('-')[0]} words and does not exceed ${wordTarget.split('-')[1] || wordTarget.replace('+', '')} words. Count your words and ensure the article is comprehensive.

Requirements:
- Start with a catchy introduction.
- Use multiple subheadings (at least 3-4 sections).
- Explain clearly, in simple English.
- Include relevant examples and details.
- End with a proper conclusion.
- Do NOT stop in the middle of a sentence.
- Make sure the total word count is within the specified range.
`;

    const result = await model.generateContent({
      contents: [{ role: "user", parts: [{ text: articlePrompt }] }],
      generationConfig: {
        maxOutputTokens,
        temperature: 0.7,
      },
    });

    const content = result.response.text() || "";
    const wordCount = content.trim().split(/\s+/).filter(Boolean).length;

    console.log("✅ Article length (chars):", content.length, "words:", wordCount);

    await sql`
      INSERT INTO creations(user_id, prompt, content, type)
      VALUES (${userId}, ${topic}, ${content}, 'article')
    `;

    if (plan !== "premium") {
      await clerkClient.users.updateUserMetadata(userId, {
        privateMetadata: { free_usage: free_usage + 1 },
      });
    }

    return res.json({ success: true, content });
  } catch (error) {
    console.error("Full error in generateArticle:", error);
    return res.status(500).json({
      success: false,
      message: error?.message || "Failed to generate article.",
    });
  }
};



export const generateBlogTitle = async (req, res) => {
  try {
    const userId = req.userId;
    const { topic, category } = req.body;
    const plan = req.plan;
    const free_usage = req.free_usage;

    console.log("📥 Body:", { topic, category });
    console.log("🔐 User:", { userId, plan, free_usage });

    if (!userId) {
      return res.status(401).json({ success: false, message: "User not authenticated" });
    }

    if (!topic || topic.trim() === "") {
      return res.json({ success: false, message: "Please provide a topic." });
    }

    if (plan !== "premium" && free_usage >= 10) {
      return res.json({ success: false, message: "Free usage limit reached (10). Upgrade to continue." });
    }

    const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
    const strongPrompt = `Generate 5 catchy and SEO-friendly blog titles on the topic "${topic}" in the category of ${category}.\n\nReturn exactly 5 title ideas as a numbered list (1. Title). Do not include any extra leading phrases (like "Here are 5"). Use only the titles.`;

    const parseLines = (text) => {
      return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line)
        .filter((line) => /^\d+\.\s+/.test(line));
    };

    const generate = async (promptText, maxTokens) => {
      const result = await model.generateContent({
        contents: [{ role: "user", parts: [{ text: promptText }] }],
        generationConfig: {
          maxOutputTokens: maxTokens,
          temperature: 0.65,
        },
      });
      const raw = result?.response?.text?.() || "";
      return { text: raw.trim(), result };
    };

    let { text: content, result } = await generate(strongPrompt, 440);
    let lines = parseLines(content);

    if (lines.length < 5) {
      console.log("⚠️ Incomplete title list (", lines.length, "lines), retrying with continuation prompt");
      const continuePrompt = `${strongPrompt}\n\nExisting output:\n${content}\n\nContinue the numbered list to reach 5 titles and show only titles.`;
      const second = await generate(continuePrompt, 260);
      content = `${content}\n${second.text.trim()}`;
      result = second.result;
      lines = parseLines(content);
    }

    if (lines.length < 5) {
      console.log("⚠️ Still incomplete (", lines.length, "lines); retrying with larger max tokens");
      const finalAttempt = await generate(strongPrompt, 660);
      content = finalAttempt.text.trim();
      result = finalAttempt.result;
      lines = parseLines(content);
    }

    console.log("✅ Blog title AI response: ", JSON.stringify(content));
    console.log(" Full result object:", result);

    if (!content || lines.length < 3) {
      return res.json({
        success: false,
        message: "The model produced an incomplete response. Please press Generate again.",
      });
    }

    await sql`
      INSERT INTO creations(user_id, prompt, content, type)
      VALUES (${userId}, ${topic}, ${content}, 'blog-title')
    `;

    if (plan !== "premium") {
      await clerkClient.users.updateUserMetadata(userId, {
        privateMetadata: { free_usage: free_usage + 1 },
      });
    }

    res.json({
      success: true,
      content,
      lineCount: lines.length,
      lines,
    });
  } catch (error) {
    console.error("Full error in generateBlogTitle:", error);
    res.json({
      success: false,
      message: error?.message || "Unknown error",
      error,
    });
  }
};

// -------------------- GENERATE IMAGE --------------------
export const generateImage = async (req, res) => {
  try {
    const userId = req.userId;
    const { prompt, publish } = req.body;
    const plan = req.plan;

    if (plan !== "premium") {
      return res.json({ success: false, message: "This feature is only available for premium subscriptions" });
    }

    const formData = new FormData();
    formData.append("prompt", prompt);

    const { data } = await axios.post("https://clipdrop-api.co/text-to-image/v1", formData, {
      headers: { "x-api-key": process.env.CLIPDROP_API_KEY },
      responseType: "arraybuffer",
    });

    const base64Image = `data:image/png;base64,${Buffer.from(data, "binary").toString("base64")}`;
    const { secure_url } = await cloudinary.uploader.upload(base64Image);

    await sql`
      INSERT INTO creations(user_id, prompt, content, type, publish)
      VALUES (${userId}, ${prompt}, ${secure_url}, 'image', ${publish ?? false})
    `;

    res.json({ success: true, content: secure_url });
  } catch (error) {
    console.error("Full error in generateImage:", error);
    if (error?.response?.data) console.error("Axios error response:", error.response.data);
    res.json({ success: false, message: error?.message || "Unknown error", error });
  }
};

// -------------------- REMOVE IMAGE BACKGROUND --------------------
export const removeImageBackground = async (req, res) => {
  try {
    const userId = req.userId;
    const plan = req.plan;

    if (plan !== "premium") return res.json({ success: false, message: "Premium only" });
    if (!req.file) return res.json({ success: false, message: "No file uploaded" });

    const { path } = req.file;

    const { secure_url } = await cloudinary.uploader.upload(path, {
      transformation: [
        { effect: 'background_removal', background_removal: 'remove_the_background' }
      ]
    });

    await sql`
      INSERT INTO creations(user_id, prompt, content, type)
      VALUES (${userId}, 'Remove background from image', ${secure_url}, 'image')
    `;

    res.json({ success: true, content: secure_url });
  } catch (error) {
    console.log(error.message);
    res.json({ success: false, message: error.message });
  }
};

// -------------------- REMOVE OBJECT FROM IMAGE --------------------
export const removeImageObject = async (req, res) => {
  try {
    const userId = req.userId;
    const plan = req.plan;
    const object = req.body.object;

    if (plan !== "premium") return res.json({ success: false, message: "Premium only" });
    if (!req.file) return res.json({ success: false, message: "No file uploaded" });
    if (!object) return res.json({ success: false, message: "No object specified" });

    const { path } = req.file;

    const { secure_url } = await cloudinary.uploader.upload(path, {
      transformation: [
        { effect: 'e_object_removal', prompt: object }
      ]
    });

    await sql`
      INSERT INTO creations(user_id, prompt, content, type)
      VALUES (${userId}, 'Remove object: ${object}', ${secure_url}, 'image')
    `;

    res.json({ success: true, content: secure_url });
  } catch (error) {
    console.log(error.message);
    res.json({ success: false, message: error.message });
  }
};

// -------------------- RESUME REVIEW --------------------
export const resumeReview = async (req, res) => {
  try {
    const userId = req.userId;
    const resume = req.file;
    const plan = req.plan;

    if (plan !== "premium") return res.json({ success: false, message: "Premium only" });
    if (resume.size > 5 * 1024 * 1024) return res.json({ success: false, message: "File size should be less than 5MB" });

    const dataBuffer = fs.readFileSync(resume.path);
    const pdfData = await pdf(dataBuffer);

    const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
    // Limit the resume text fed to the model to avoid prompt truncation and keep response quality high.
    const trimmedText = pdfData.text.length > 12000 ? pdfData.text.slice(0, 12000) + "\n\n[TRUNCATED]" : pdfData.text;
    const prompt = `You are a professional resume editor and career advisor. Review the resume content below and provide a detailed analysis in these sections:\n\n1) Summary of strengths\n2) Areas for improvement\n3) Missing critical details (skills, experience, metrics, keywords)\n4) Formatting and readability suggestions\n5) Suggested target roles and personal branding improvements\n\nResume content:\n\n${trimmedText}`;

    const result = await model.generateContent({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        maxOutputTokens: 1200,
        temperature: 0.55,
      },
    });

    let content = result.response.text();

    const lines = (text) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

    // if response is short, ask for a longer review (10-20 lines)
    const ensureLongReview = async (currentContent, round) => {
      let c = currentContent.trim();
      let cnt = lines(c).length;

      if (cnt < 10 && round < 3) {
        const expandPrompt = `You provided a short response. Please expand the resume review to at least 10-20 lines, maintain the same structure, and include concrete examples/improvements. Current response:\n\n${c}`;
        const expanded = await model.generateContent({
          contents: [{ role: "user", parts: [{ text: expandPrompt }] }],
          generationConfig: {
            maxOutputTokens: 1200,
            temperature: 0.58,
          },
        });
        const expandedText = expanded.response.text() || "";
        const combined = `${c}\n\n${expandedText}`.trim();
        if (lines(combined).length > cnt) {
          c = combined;
          cnt = lines(c).length;
        }
      }

      return { content: c, lineCount: cnt };
    };

    let check = await ensureLongReview(content, 1);
    content = check.content;

    if (check.lineCount < 10) {
      // another retry for very short output
      const second = await ensureLongReview(content, 2);
      content = second.content;
      check = second;
    }

    if (check.lineCount < 10) {
      // third attempt fallback
      const third = await ensureLongReview(content, 3);
      content = third.content;
      check = third;
    }

    if (check.lineCount < 10) {
      return res.json({
        success: false,
        message: "Resume review output is too short; please try again with a different resume or wait a few seconds.",
      });
    }

    await sql`
      INSERT INTO creations(user_id, prompt, content, type)
      VALUES (${userId}, 'review the uploaded resume', ${content}, 'resume-review')
    `;

    res.json({ success: true, content });
  } catch (error) {
    console.log(error.message);
    res.json({ success: false, message: error.message });
  }
};
