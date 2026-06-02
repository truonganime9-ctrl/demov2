const express = require('express');
const cors = require('cors');
const scdl = require('soundcloud-downloader').default;
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();

app.use(cors());
app.use(express.json()); // Hỗ trợ đọc dữ liệu JSON gửi lên từ Client
app.use(express.static(__dirname));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Đảm bảo thư mục lưu trữ file nhạc/ảnh upload tồn tại trên máy chủ
if (!fs.existsSync('./uploads')) {
    fs.mkdirSync('./uploads');
}

/* ==========================================================================
   CSDL TRONG BỘ NHỚ (IN-MEMORY DATABASE MOCK)
   ========================================================================== */
const users = [
    { id: "1", username: "admin", password: "123", role: "admin", isPremium: true, avatar: "https://picsum.photos/200?random=1" }
];
const likedSongs = new Map();   // userId -> danh sách bài hát yêu thích
const historySongs = new Map(); // userId -> danh sách lịch sử nghe nhạc
const customSongs = [];         // kho lưu nhạc do người dùng Premium upload lên Cloud
const memoryCache = new Map();  // Cache tìm kiếm để tối ưu SoundCloud API

/* ==========================================================================
   CẤU HÌNH MULTER ĐỂ TIẾP NHẬN FILE NHẠC MP3 & ẢNH BÌA UPLOAD
   ========================================================================== */
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, './uploads/');
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});
const upload = multer({ storage: storage });

/* ==========================================================================
   MIDDLEWARE XÁC THỰC NGƯỜI DÙNG QUA TOKEN GIẢ LẬP BẢO MẬT
   ========================================================================== */
function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: "Bạn chưa đăng nhập hoặc phiên làm việc hết hạn!" });

    const user = users.find(u => `mock-token-${u.id}` === token);
    if (!user) return res.status(403).json({ error: "Phiên đăng nhập không hợp lệ!" });

    req.user = user;
    next();
}

/* ==========================================================================
   MỤC 1 & 4: ROUTE THỰC HIỆN AUTHENTICATION (REGISTER / LOGIN / PROFILE)
   ========================================================================== */
app.post('/api/auth/register', (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: "Vui lòng điền đầy đủ tài khoản và mật khẩu!" });

    if (users.find(u => u.username === username)) {
        return res.status(400).json({ error: "Tên tài khoản này đã được sử dụng!" });
    }

    const newUser = {
        id: String(users.length + 1),
        username: username,
        password: password,
        role: username.toLowerCase().includes('admin') ? 'admin' : 'user',
        isPremium: false,
        avatar: `https://picsum.photos/200?random=${Date.now()}`
    };
    users.push(newUser);
    res.json({ success: true });
});

app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body;
    const user = users.find(u => u.username === username && u.password === password);
    if (!user) return res.status(400).json({ error: "Tài khoản hoặc mật khẩu không chính xác!" });

    const token = `mock-token-${user.id}`;
    res.json({ token, user });
});

app.get('/api/auth/me', authenticateToken, (req, res) => {
    res.json(req.user);
});

/* ==========================================================================
   MỤC 2: KÍCH HOẠT VÀ NÂNG CẤP PREMIUM TỰ ĐỘNG QUA QR CODE
   ========================================================================== */
app.post('/api/premium/activate', authenticateToken, (req, res) => {
    const user = users.find(u => u.id === req.user.id);
    if (user) {
        user.isPremium = true;
        return res.json({ 
            success: true, 
            message: "🎉 Kích hoạt tài khoản Premium thành công! Chào mừng chủ tịch VIP." 
        });
    }
    res.status(400).json({ error: "Không tìm thấy thông tin tài khoản trên hệ thống!" });
});

/* ==========================================================================
   MỤC 5 & 6: ROUTE QUẢN LÝ BÀI HÁT ĐÃ THÍCH & LỊCH SỬ PHÁT NHẠC
   ========================================================================== */
app.post('/api/user/like', authenticateToken, (req, res) => {
    const { song } = req.body;
    const userId = req.user.id;
    if (!likedSongs.has(userId)) likedSongs.set(userId, []);

    const list = likedSongs.get(userId);
    if (!list.some(s => s.src === song.src)) {
        list.push(song);
    }
    res.json({ success: true });
});

app.get('/api/user/likes', authenticateToken, (req, res) => {
    res.json(likedSongs.get(req.user.id) || []);
});

app.post('/api/user/history', authenticateToken, (req, res) => {
    const { song } = req.body;
    const userId = req.user.id;
    if (!historySongs.has(userId)) historySongs.set(userId, []);

    const list = historySongs.get(userId);
    // Loại bỏ bài trùng lặp cũ để đưa bản ghi mới nghe lên đầu danh sách
    const filtered = list.filter(s => s.src !== song.src);
    filtered.unshift(song);
    
    if (filtered.length > 30) filtered.pop(); // Giới hạn lưu tối đa 30 bài gần nhất
    historySongs.set(userId, filtered);
    res.json({ success: true });
});

app.get('/api/user/history', authenticateToken, (req, res) => {
    res.json(historySongs.get(req.user.id) || []);
});

/* ==========================================================================
   MỤC 7: XỬ LÝ UPLOAD FILE MP3 NHẠC CÁ NHÂN LÊN CLOUD HỆ THỐNG
   ========================================================================== */
app.post('/api/music/upload', authenticateToken, upload.fields([{ name: 'audio', maxCount: 1 }, { name: 'image', maxCount: 1 }]), (req, res) => {
    if (!req.user.isPremium) return res.status(403).json({ error: "Tính năng upload nhạc Cloud chỉ dành riêng cho tài khoản Premium! 👑" });

    const title = req.body.title;
    const audioFiles = req.files['audio'];
    const imageFiles = req.files['image'];

    if (!title || !audioFiles) return res.status(400).json({ error: "Vui lòng nhập tên bài hát và đính kèm tệp âm thanh MP3 đầy đủ!" });

    const host = req.get('host');
    const protocol = req.protocol;
    
    const audioUrl = `${protocol}://${host}/uploads/${audioFiles[0].filename}`;
    const imageUrl = imageFiles ? `${protocol}://${host}/uploads/${imageFiles[0].filename}` : 'https://picsum.photos/500?random=' + Math.random();

    const newSong = {
        title: title,
        artist: req.user.username,
        img: imageUrl,
        src: audioUrl,
        isLocal: true
    };

    customSongs.push(newSong);
    res.json({ success: true, song: newSong });
});

app.get('/api/music/custom', (req, res) => {
    res.json(customSongs);
});

/* ==========================================================================
   MỤC 9: CORE ENGINE - KẾT NỐI API SOUNDCLOUD THỰC TẾ CÓ BẢO MẬT CACHE
   ========================================================================== */
app.get('/api/search', async (req, res) => {
    const query = req.query.q;
    if (!query) return res.json([]);
    if (memoryCache.has(query)) return res.json(memoryCache.get(query));

    try {
        const results = await scdl.search({ query: query, resourceType: 'tracks', limit: 40 });
        const songs = results.collection.map(song => ({
            title: song.title || 'Unknown',
            artist: song.user?.username || 'Unknown Artist',
            img: song.artwork_url ? song.artwork_url.replace('-large', '-t500x500') : 'https://picsum.photos/500?random=' + Math.random(),
            src: song.permalink_url,
            isLocal: false
        }));
        memoryCache.set(query, songs);
        res.json(songs);
    } catch (err) {
        res.json([]);
    }
});

app.get('/api/home', async (req, res) => {
    try {
        const result = await scdl.search({ query: 'Vpop Hot Hits', resourceType: 'tracks', limit: 20 });
        res.json(result.collection.map(song => ({ 
            title: song.title || 'Unknown', 
            artist: song.user?.username || 'Unknown Artist', 
            img: song.artwork_url ? song.artwork_url.replace('-large', '-t500x500') : 'https://picsum.photos/500?random=' + Math.random(), 
            src: song.permalink_url,
            isLocal: false 
        })));
    } catch (e) { res.json([]); }
});

/* ==========================================================================
   MỤC 12: ADMIN PANEL ĐIỀU KHIỂN QUYỀN HẠN TOÀN CỤC HỆ THỐNG
   ========================================================================== */
app.get('/api/admin/users', authenticateToken, (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: "Bạn không có thẩm quyền truy cập Admin Panel!" });
    res.json(users.map(u => ({ id: u.id, username: u.username, role: u.role, isPremium: u.isPremium })));
});

app.post('/api/admin/toggle-premium', authenticateToken, (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: "Bạn không có thẩm quyền thực hiện thao tác này!" });
    const { userId } = req.body;
    const user = users.find(u => u.id === userId);
    if (!user) return res.status(404).json({ error: "Không tìm thấy tài khoản yêu cầu chỉnh sửa!" });

    user.isPremium = !user.isPremium;
    res.json({ success: true, message: `Thay đổi trạng thái Premium tài khoản [${user.username}] thành công!` });
});

/* ==========================================================================
   SERVER KHỞI CHẠY (HỖ TRỢ CHẠY HOÀN HẢO CẢ TRÊN LOCAL HOẶC RENDER CLOUD)
   ========================================================================== */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`\n=============================================================`);
    console.log(`🚀 SPOTCLOUD PRO SERVER IS RUNNING SUCCESFULLY AT PORT: ${PORT}`);
    console.log(`=============================================================\n`);
});