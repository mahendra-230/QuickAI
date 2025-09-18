import sql from "../configs/db.js";




export const getUserCreations = async (req, res) => {
  try {
    // If you use Clerk's middleware, userId is set by your auth middleware
    const userId = req.userId;

    const creations = await sql`
      SELECT * FROM creations
      WHERE user_id = ${userId}
      ORDER BY created_at DESC
    `;

    res.json({
      success: true,
      creations,
    });
  } catch (error) {
    res.json({
      success: false,
      message: error.message,
    });
  }
};

export const getPublishedCreations = async (req, res) => {
  try {
    const creations = await sql`
      SELECT * FROM creations
      WHERE publish = true
      ORDER BY created_at DESC
    `;
    res.json({ success: true, creations });
  } catch (error) {
    res.json({
      success: false,
      message: error.message,
    });
  }
};

export const toggleLikeCreation = async (req, res) => {
  try {
    const userId = req.auth();
    const { id } = req.body;
    const [creation] = await sql`
      SELECT * FROM creations
      WHERE id = ${id}
    `;
    if (!creation) {
      return res.json({ success: false, message: "Creation not found" });
    }

    const likes = creation.likes || [];
    const userIdstr = userId.toString();
    let updatedLikes;
    let message;

    if (likes.includes(userIdstr)) {
        updatedLikes = likes.filter((like) => like !== userIdstr);
        message = "Like removed";
    }
    else {
        updatedLikes = [...likes, userIdstr];
        message = "Like added";
    }
    const formattedArray = `{{${updatedLikes.join(",")}}}`;

    await sql`
      UPDATE creations
      SET likes = ${formattedArray}::text[]
      WHERE id = ${id}
    `;


    res.json({ success: true, message });
  } catch (error) {
    res.json({
      success: false,
      message: error.message,
    });
  }
};

