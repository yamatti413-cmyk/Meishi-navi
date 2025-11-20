import { useState, useEffect, useCallback } from 'react';
import { initializeApp } from 'firebase/app';
import { 
  getAuth, 
  GoogleAuthProvider, 
  signInWithPopup, 
  signOut, 
  onAuthStateChanged 
} from 'firebase/auth';
import { 
  getFirestore, 
  collection, 
  addDoc, 
  query, 
  where, 
  onSnapshot, 
  doc, 
  updateDoc, 
  deleteDoc,
  setDoc,
  orderBy
} from 'firebase/firestore';
import { 
  getStorage, 
  ref, 
  uploadBytes, 
  getDownloadURL, 
  deleteObject 
} from 'firebase/storage';

// --- Config ---
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

const GEMINI_API_KEY = import.meta.env.VITE_GEMINI_API_KEY;
const ADMIN_EMAIL = import.meta.env.VITE_ADMIN_EMAIL;

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const storage = getStorage(app);

// ======================================================================
// 1. Helpers (Utils)
// ======================================================================
const fileToBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.readAsDataURL(file);
  reader.onload = () => resolve(reader.result.split(',')[1]);
  reader.onerror = error => reject(error);
});

const base64ToFile = (base64, filename, mimeType) => {
  const byteCharacters = atob(base64);
  const byteNumbers = new Array(byteCharacters.length);
  for (let i = 0; i < byteCharacters.length; i++) {
    byteNumbers[i] = byteCharacters.charCodeAt(i);
  }
  const byteArray = new Uint8Array(byteNumbers);
  const blob = new Blob([byteArray], { type: mimeType });
  return new File([blob], filename, { type: mimeType });
};

// ======================================================================
// 2. Custom Hooks (Logic Separation)
// ======================================================================

/**
 * 認証ロジックを管理するフック
 */
const useAuth = () => {
  const [user, setUser] = useState(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      setLoading(true);
      if (currentUser) {
        if (currentUser.email === ADMIN_EMAIL) {
          setUser(currentUser);
          setIsAdmin(true);
          setDoc(doc(db, "users", currentUser.uid), { email: currentUser.email, name: currentUser.displayName }, { merge: true });
        } else {
          alert("管理者権限がありません。");
          signOut(auth);
          setUser(null);
          setIsAdmin(false);
        }
      } else {
        setUser(null);
        setIsAdmin(false);
      }
      setLoading(false);
    });
    return () => unsubscribe();
  }, []);

  const login = async () => {
    try { await signInWithPopup(auth, new GoogleAuthProvider()); } catch (e) { console.error(e); }
  };
  const logout = () => signOut(auth);

  return { user, isAdmin, loading, login, logout };
};

/**
 * Gemini AI処理を管理するフック
 * (Structured Outputs 対応)
 */
const useGemini = (showToast) => {
  const [isProcessingOcr, setIsProcessingOcr] = useState(false);
  const [isProcessingImage, setIsProcessingImage] = useState(false);

  // ★改善点: JSON Schemaを使った確実なパース
  const runOcr = async (imageFile) => {
    if (!GEMINI_API_KEY) return null;
    setIsProcessingOcr(true);
    try {
      const base64Image = await fileToBase64(imageFile);
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-09-2025:generateContent?key=${GEMINI_API_KEY}`;
      
      const payload = {
        contents: [{ parts: [{ text: "Extract info from this business card." }, { inlineData: { mimeType: imageFile.type, data: base64Image } }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              name: { type: "STRING" },
              company: { type: "STRING" },
              department: { type: "STRING" },
              position: { type: "STRING" },
              email: { type: "STRING" },
              phone: { type: "STRING" }
            }
          }
        }
      };

      const response = await fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const result = await response.json();
      const text = result.candidates?.[0]?.content?.parts?.[0]?.text;
      
      if (text) {
        showToast("情報の読み取りに成功しました", "success");
        return JSON.parse(text); // Schemaを使っているので確実にparseできる
      }
      return null;
    } catch (e) {
      console.error("OCR Error", e);
      showToast("OCR処理に失敗しました", "error");
      return null;
    } finally {
      setIsProcessingOcr(false);
    }
  };

  const runImageEdit = async (imageFile) => {
    if (!GEMINI_API_KEY) return null;
    // 画像編集はバックグラウンドで行うためステート管理は呼び出し元に任せる場合もあるが、ここではシンプルに
    const base64Image = await fileToBase64(imageFile);
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image-preview:generateContent?key=${GEMINI_API_KEY}`;
    const payload = {
      contents: [{ parts: [{ text: "名刺画像の背景を白(#FFFFFF)にして、名刺が中央に来るようにトリミングしてください。また、名刺の文字が正しく読める向き（水平）に回転させてください。" }, { inlineData: { mimeType: imageFile.type, data: base64Image } }] }],
      generationConfig: { responseModalities: ['IMAGE'] }
    };
    try {
      const response = await fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const result = await response.json();
      const data = result?.candidates?.[0]?.content?.parts?.find(p => p.inlineData)?.inlineData;
      return data ? base64ToFile(data.data, `edited_${imageFile.name}`, data.mimeType || imageFile.type) : null;
    } catch (e) { console.error("Image Edit Error", e); return null; }
  };

  return { runOcr, runImageEdit, isProcessingOcr };
};

/**
 * 名刺データのCRUDを管理するフック
 */
const useCards = (user, isAdmin, showToast, runImageEdit) => {
  const [cards, setCards] = useState([]);
  const [filteredCards, setFilteredCards] = useState([]);
  const [isUploading, setIsUploading] = useState(false);

  // Read
  useEffect(() => {
    if (!isAdmin || !user) { setCards([]); return; }
    const q = query(collection(db, "cards"), where("ownerId", "==", user.uid), orderBy("createdAt", "desc"));
    return onSnapshot(q, (snapshot) => {
      const d = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      setCards(d);
    });
  }, [isAdmin, user]);

  // Storage Upload Helper
  const uploadImage = async (file, uid) => {
    if (!file) return null;
    const sRef = ref(storage, `cards/${uid}/${Date.now()}_${file.name}`);
    await uploadBytes(sRef, file);
    return await getDownloadURL(sRef);
  };

  // Create
  const addCard = async (newCard) => {
    if (!isAdmin || !user) return;
    setIsUploading(true);
    try {
      let url = '';
      if (newCard.imageFile) {
        // 画像編集を実行
        const edited = await runImageEdit(newCard.imageFile);
        url = await uploadImage(edited || newCard.imageFile, user.uid);
      }
      await addDoc(collection(db, "cards"), { ...newCard, ownerId: user.uid, imageUrl: url, createdAt: new Date(), imageFile: null });
      showToast("名刺を登録しました", "success");
      return true; // 成功
    } catch (err) {
      console.error(err);
      showToast("登録に失敗しました", "error");
      return false;
    } finally {
      setIsUploading(false);
    }
  };

  // Update
  const updateCard = async (editingCard) => {
    if (!editingCard || !user) return;
    setIsUploading(true);
    try {
      let url = editingCard.imageUrl;
      let newUp = false;
      if (editingCard.imageFile) {
        newUp = true;
        const edited = await runImageEdit(editingCard.imageFile);
        url = await uploadImage(edited || editingCard.imageFile, user.uid);
      }
      await updateDoc(doc(db, "cards", editingCard.id), { ...editingCard, imageUrl: url, imageFile: null });
      if (newUp && editingCard.imageUrl && editingCard.imageUrl !== url) {
        try { await deleteObject(ref(storage, editingCard.imageUrl)); } catch(e){}
      }
      showToast("名刺を更新しました", "success");
      return true;
    } catch (err) {
      console.error(err);
      showToast("更新に失敗しました", "error");
      return false;
    } finally {
      setIsUploading(false);
    }
  };

  // Delete
  const deleteCard = async (card) => {
    if (!isAdmin || !user || !card.id) return;
    if (!confirm(`削除しますか？`)) return;
    try {
      if (card.imageUrl) try { await deleteObject(ref(storage, card.imageUrl)); } catch(e){}
      await deleteDoc(doc(db, "cards", card.id));
      showToast("名刺を削除しました", "info");
    } catch (e) { console.error(e); showToast("削除に失敗しました", "error"); }
  };

  return { cards, addCard, updateCard, deleteCard, isUploading };
};


// ======================================================================
// 3. UI Components
// ======================================================================
const LoadingSpinner = ({ text }) => (
  <div className="flex items-center justify-center gap-3 p-3 bg-cyan-950/50 border border-cyan-500/30 rounded-lg text-cyan-400 animate-pulse">
    <svg className="animate-spin h-5 w-5" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
    <span className="text-sm font-medium tracking-wider">{text}</span>
  </div>
);

const Toast = ({ message, type, onClose }) => {
  useEffect(() => { const t = setTimeout(onClose, 3000); return () => clearTimeout(t); }, [onClose]);
  const bgColors = { success: 'bg-emerald-500', error: 'bg-red-500', info: 'bg-cyan-600' };
  return (
    <div className={`fixed bottom-24 left-1/2 transform -translate-x-1/2 z-[200] flex items-center gap-2 px-4 py-3 rounded-full shadow-lg shadow-black/50 text-white font-bold text-sm animate-in slide-in-from-bottom-5 fade-in duration-300 ${bgColors[type] || bgColors.info}`}>
      <span>{message}</span>
    </div>
  );
};

const Header = ({ user, onLogout, title, onLogoClick }) => (
  <header className="flex justify-between items-center py-4 px-6 bg-slate-900/90 backdrop-blur-md border-b border-slate-800 sticky top-0 z-50">
    <div onClick={onLogoClick} className="flex items-center gap-2 cursor-pointer active:scale-95 transition-transform select-none">
      <div className="w-8 h-8 bg-gradient-to-br from-cyan-500 to-blue-600 rounded-lg flex items-center justify-center shadow-lg shadow-cyan-500/20 pointer-events-none">
        <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V8a2 2 0 00-2-2h-5m-4 0V5a2 2 0 114 0v1m-4 0a2 2 0 104 0m-5 8a2 2 0 100-4 2 2 0 000 4zm0 0c1.306 0 2.417.835 2.83 2M9 14a3.001 3.001 0 00-2.83 2M15 11h3m-3 4h2" /></svg>
      </div>
      <h1 className="text-xl font-bold text-slate-100 tracking-tight pointer-events-none">名刺<span className="text-cyan-400">ナビ</span></h1>
      <span className="text-slate-500 text-sm border-l border-slate-700 pl-3 ml-1">{title}</span>
    </div>
    <button onClick={onLogout} className="text-slate-400 hover:text-white transition-colors p-2 rounded-full hover:bg-slate-800/50 relative z-50">
      <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/></svg>
    </button>
  </header>
);

const BottomNavigation = ({ currentView, setView }) => (
  <div className="fixed bottom-0 left-0 right-0 bg-slate-900/95 backdrop-blur-lg border-t border-slate-800 pb-safe z-50 h-20 shadow-2xl">
    <div className="flex justify-around items-center h-16 max-w-md mx-auto">
      <button onClick={() => setView('list')} className={`flex flex-col items-center justify-center w-full h-full active:scale-90 transition-transform ${currentView === 'list' ? 'text-cyan-400' : 'text-slate-500'}`}>
        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/></svg>
        <span className="text-[10px] font-medium mt-1">一覧</span>
      </button>
      <div className="relative -top-6">
        <button onClick={() => setView('form')} className={`flex items-center justify-center w-16 h-16 rounded-full shadow-lg shadow-cyan-500/40 transition-transform active:scale-95 border-4 border-slate-900 ${currentView === 'form' ? 'bg-cyan-400 text-slate-900' : 'bg-slate-700 text-slate-300 border-slate-800'}`}>
          <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>
        </button>
      </div>
      <button onClick={() => alert("設定機能は今後実装予定です")} className="flex flex-col items-center justify-center w-full h-full text-slate-500 active:scale-90 transition-transform">
        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.1a2 2 0 0 1-1-1.72v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
        <span className="text-[10px] font-medium mt-1">設定</span>
      </button>
    </div>
  </div>
);

const ImageModal = ({ imageUrl, onClose }) => {
  if (!imageUrl) return null;
  return (
    <div className="fixed inset-0 bg-black/90 z-[100] flex items-center justify-center p-4 cursor-pointer animate-in fade-in duration-200 touch-none" onClick={onClose}>
      <div className="relative max-w-full max-h-full">
        <img src={imageUrl} alt="Expanded" className="max-w-full max-h-[90dvh] object-contain rounded shadow-2xl" />
        <p className="text-white/70 text-center mt-4 text-sm">タップして閉じる</p>
      </div>
    </div>
  );
};

const CardItem = ({ card, onEdit, onDelete, onImageClick }) => {
  const formatDate = (timestamp) => {
    if (!timestamp) return '-';
    const date = timestamp.toDate ? timestamp.toDate() : new Date(timestamp);
    return date.toLocaleDateString('ja-JP');
  };

  return (
    <div className="bg-slate-800/40 backdrop-blur-sm border border-slate-700/50 rounded-xl overflow-hidden hover:border-cyan-500/30 transition-all duration-300 group grid grid-cols-[1fr_35%] h-48 shadow-lg relative">
      <div className="p-3 flex flex-col justify-between overflow-hidden border-r border-slate-700/50 bg-slate-900/30">
        <div className="overflow-y-auto pr-1 custom-scrollbar pb-2">
          <div className="mb-2">
            <h3 className="text-base font-bold text-slate-100 truncate leading-tight">{card.name}</h3>
            <p className="text-[10px] text-slate-400 truncate">{card.company}</p>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[10px] leading-4">
            <dt className="text-slate-500 font-medium text-right">登録日</dt><dd className="text-slate-300 truncate">{formatDate(card.createdAt)}</dd>
            <dt className="text-slate-500 font-medium text-right">部署</dt><dd className="text-slate-300 truncate">{card.department || '-'}</dd>
            <dt className="text-slate-500 font-medium text-right">役職</dt><dd className="text-slate-300 truncate">{card.position || '-'}</dd>
            <dt className="text-slate-500 font-medium text-right">Email</dt><dd className="text-slate-300 truncate">{card.email || '-'}</dd>
            <dt className="text-slate-500 font-medium text-right">Tel</dt><dd className="text-slate-300 truncate">{card.phone || '-'}</dd>
            <dt className="text-slate-500 font-medium text-right">評価</dt><dd className="text-amber-400">{'★'.repeat(card.rating)}</dd>
          </dl>
          <div className="flex flex-wrap gap-1 mt-2">
            {card.tag1 && <span className="px-1.5 py-0.5 bg-cyan-950/60 text-cyan-400 border border-cyan-900/50 rounded text-[9px]">{card.tag1}</span>}
            {card.tag2 && <span className="px-1.5 py-0.5 bg-slate-700/50 text-slate-400 border border-slate-600/50 rounded text-[9px]">{card.tag2}</span>}
          </div>
        </div>
        <div className="flex justify-start gap-3 mt-1 pt-1 border-t border-slate-700/30 relative z-20">
          <button onClick={(e) => { e.stopPropagation(); onEdit(card); }} className="text-cyan-400 hover:text-cyan-300 text-xs flex items-center gap-1 py-1 px-2 hover:bg-cyan-900/20 rounded cursor-pointer relative z-50">
            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>編集
          </button>
          <button onClick={(e) => { e.stopPropagation(); onDelete(card); }} className="text-slate-500 hover:text-red-400 text-xs flex items-center gap-1 py-1 px-2 hover:bg-slate-800 rounded cursor-pointer relative z-50">
            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>削除
          </button>
        </div>
      </div>
      <div className="bg-black relative group cursor-pointer h-full z-10" onClick={() => onImageClick(card.imageUrl)}>
        {card.imageUrl ? (
          <>
            <img src={card.imageUrl} alt={card.name} className="w-full h-full object-cover opacity-90 group-hover:opacity-100 transition-opacity" />
            <div className="absolute inset-0 bg-black/30 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
              <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
            </div>
          </>
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center text-slate-700 bg-slate-950 gap-1">
            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>
            <span className="text-[9px]">No Image</span>
          </div>
        )}
      </div>
    </div>
  );
};

const CardList = ({ cards, searchTag, onSearchChange, onEdit, onDelete, onImageClick }) => {
  const [filteredCards, setFilteredCards] = useState([]);
  useEffect(() => {
    if (searchTag === '') { setFilteredCards(cards); return; }
    const lower = searchTag.toLowerCase();
    setFilteredCards(cards.filter(c => 
      (c.tag1 && c.tag1.toLowerCase().includes(lower)) || (c.tag2 && c.tag2.toLowerCase().includes(lower)) ||
      (c.name && c.name.toLowerCase().includes(lower)) || (c.company && c.company.toLowerCase().includes(lower))
    ));
  }, [searchTag, cards]);

  return (
    <div className="pb-24">
      <div className="sticky top-[73px] z-20 mb-6 px-1">
        <div className="relative max-w-xl mx-auto">
          <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
            <svg className="h-5 w-5 text-slate-500" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
          </div>
          <input type="text" placeholder="キーワード検索..." value={searchTag} onChange={(e) => onSearchChange(e.target.value)} className="w-full pl-10 p-3 bg-slate-800/90 backdrop-blur-md rounded-full border border-slate-700 focus:border-cyan-500 focus:ring-2 focus:ring-cyan-500/20 outline-none text-slate-200 shadow-lg transition-all" />
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {filteredCards.length > 0 ? filteredCards.map(card => <CardItem key={card.id} card={card} onEdit={onEdit} onDelete={onDelete} onImageClick={onImageClick} />) : <div className="col-span-full py-12 text-center text-slate-500 bg-slate-800/30 rounded-2xl border border-dashed border-slate-700"><p>表示する名刺がありません。</p></div>}
      </div>
    </div>
  );
};

const CardForm = ({ newCard, onFormChange, onFileChange, onSubmit, isUploading, isProcessingOcr, setNewCard }) => {
  const handleInputChange = (e) => onFormChange(e, setNewCard);
  const handleFile = (e) => onFileChange(e, setNewCard);
  return (
    <div className="pb-24 max-w-2xl mx-auto animate-in fade-in slide-in-from-bottom-4 duration-300">
      <div className="bg-slate-800/50 backdrop-blur-sm border border-slate-700/50 p-6 rounded-2xl shadow-xl mt-6">
        <div className="flex items-center gap-2 mb-6">
          <div className="w-1 h-6 bg-cyan-500 rounded-full"></div>
          <h2 className="text-xl font-bold text-slate-100">新規登録</h2>
        </div>
        <form onSubmit={onSubmit} className="space-y-5">
          <div className="relative group">
            <label className="block w-full aspect-video rounded-xl border-2 border-dashed border-slate-600 hover:border-cyan-500 hover:bg-slate-700/30 transition-all cursor-pointer flex flex-col items-center justify-center gap-2 text-slate-400 hover:text-cyan-400 bg-slate-800/50 overflow-hidden">
              {newCard.imageFile ? (
                <>
                  <p className="text-sm font-medium z-10 bg-black/50 px-3 py-1 rounded-full backdrop-blur-sm">{newCard.imageFile.name}</p>
                  <img src={URL.createObjectURL(newCard.imageFile)} className="absolute inset-0 w-full h-full object-cover opacity-50 group-hover:opacity-70 transition-opacity" alt="Preview" />
                </>
              ) : (
                <>
                  <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>
                  <span className="text-sm">カメラを起動 / 画像を選択</span>
                </>
              )}
              <input type="file" accept="image/*" capture="environment" onChange={handleFile} className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" />
            </label>
          </div>
          {isProcessingOcr && <LoadingSpinner text="Geminiが解析中..." />}
          <div className="grid grid-cols-1 gap-4">
            <input type="text" name="name" placeholder="氏名" value={newCard.name} onChange={handleInputChange} className="w-full p-3 bg-slate-900/50 rounded-lg border border-slate-700 focus:border-cyan-500 outline-none text-white" required />
            <input type="text" name="company" placeholder="会社名" value={newCard.company} onChange={handleInputChange} className="w-full p-3 bg-slate-900/50 rounded-lg border border-slate-700 focus:border-cyan-500 outline-none text-white" />
            <div className="grid grid-cols-2 gap-3">
              <input type="text" name="department" placeholder="部署" value={newCard.department} onChange={handleInputChange} className="w-full p-3 bg-slate-900/50 rounded-lg border border-slate-700 focus:border-cyan-500 outline-none text-white text-sm" />
              <input type="text" name="position" placeholder="役職" value={newCard.position} onChange={handleInputChange} className="w-full p-3 bg-slate-900/50 rounded-lg border border-slate-700 focus:border-cyan-500 outline-none text-white text-sm" />
            </div>
            <input type="email" name="email" placeholder="Email" value={newCard.email} onChange={handleInputChange} className="w-full p-3 bg-slate-900/50 rounded-lg border border-slate-700 focus:border-cyan-500 outline-none text-white" />
            <input type="tel" name="phone" placeholder="電話番号" value={newCard.phone} onChange={handleInputChange} className="w-full p-3 bg-slate-900/50 rounded-lg border border-slate-700 focus:border-cyan-500 outline-none text-white" />
            <div className="grid grid-cols-2 gap-3">
              <input type="text" name="tag1" placeholder="タグ1" value={newCard.tag1} onChange={handleInputChange} className="w-full p-3 bg-slate-900/50 rounded-lg border border-slate-700 focus:border-cyan-500 text-sm text-white" />
              <input type="text" name="tag2" placeholder="タグ2" value={newCard.tag2} onChange={handleInputChange} className="w-full p-3 bg-slate-900/50 rounded-lg border border-slate-700 focus:border-cyan-500 text-sm text-white" />
            </div>
            <div className="bg-slate-900/30 p-3 rounded-lg border border-slate-700/50">
              <label className="block text-xs font-medium text-slate-400 mb-2 flex justify-between"><span>評価</span><span className="text-amber-400">{'★'.repeat(newCard.rating)}</span></label>
              <input type="range" name="rating" min="1" max="5" value={newCard.rating} onChange={handleInputChange} className="w-full h-2 bg-slate-700 rounded-lg appearance-none cursor-pointer accent-amber-500" />
            </div>
            <textarea name="memo" placeholder="メモ" value={newCard.memo} onChange={handleInputChange} className="w-full p-3 bg-slate-900/50 rounded-lg border border-slate-700 focus:border-cyan-500 outline-none text-white h-20 resize-none"></textarea>
          </div>
          <button type="submit" disabled={isUploading || isProcessingOcr} className="w-full py-3.5 bg-gradient-to-r from-cyan-600 to-blue-600 text-white rounded-xl font-bold shadow-lg hover:scale-[1.02] transition-transform disabled:opacity-50">
            {isUploading ? <LoadingSpinner text="処理中..." /> : "登録する"}
          </button>
        </form>
      </div>
    </div>
  );
};

const EditModal = ({ card, setCard, onClose, onSave, isUploading, isProcessingOcr, onFileChange, onFormChange }) => {
  const handleInputChange = (e) => onFormChange(e, setCard);
  const handleFile = (e) => onFileChange(e, setCard);
  return (
    <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center z-[100] p-4 overscroll-contain">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90dvh] overflow-y-auto flex flex-col">
        <div className="p-5 border-b border-slate-800 flex justify-between items-center sticky top-0 bg-slate-900 z-10">
          <h2 className="text-xl font-bold text-white">名刺編集</h2>
          <button onClick={onClose} className="text-slate-500 hover:text-white"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
        </div>
        <form onSubmit={onSave} className="p-6 space-y-5">
          <div className="flex gap-4 items-start bg-slate-800/50 p-4 rounded-xl border border-slate-700/50">
            <div className="w-24 h-24 bg-slate-900 rounded-lg border border-slate-700 overflow-hidden flex-shrink-0">
              {card.imageUrl ? <img src={card.imageUrl} alt="Current" className="w-full h-full object-cover" /> : <div className="w-full h-full flex items-center justify-center text-slate-600 text-xs">No Image</div>}
            </div>
            <div className="flex-grow">
              <label className="block text-sm font-medium text-slate-300 mb-2">画像の変更</label>
              <input type="file" accept="image/*" capture="environment" onChange={handleFile} className="block w-full text-sm text-slate-400 file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-xs file:font-bold file:bg-slate-700 file:text-cyan-400 hover:file:bg-slate-600 cursor-pointer" />
            </div>
          </div>
          {isProcessingOcr && <LoadingSpinner text="Geminiが再解析中..." />}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-4">
              <input type="text" name="name" value={card.name} onChange={handleInputChange} className="w-full p-3 bg-slate-800 rounded-lg border border-slate-700 text-white" required />
              <input type="text" name="company" value={card.company} onChange={handleInputChange} className="w-full p-3 bg-slate-800 rounded-lg border border-slate-700 text-white" />
              <input type="text" name="department" value={card.department} onChange={handleInputChange} className="w-full p-3 bg-slate-800 rounded-lg border border-slate-700 text-white" />
              <input type="text" name="position" value={card.position} onChange={handleInputChange} className="w-full p-3 bg-slate-800 rounded-lg border border-slate-700 text-white" />
            </div>
            <div className="space-y-4">
              <input type="email" name="email" value={card.email} onChange={handleInputChange} className="w-full p-3 bg-slate-800 rounded-lg border border-slate-700 text-white" />
              <input type="tel" name="phone" value={card.phone} onChange={handleInputChange} className="w-full p-3 bg-slate-800 rounded-lg border border-slate-700 text-white" />
              <div className="grid grid-cols-2 gap-2">
                <input type="text" name="tag1" value={card.tag1} onChange={handleInputChange} className="w-full p-3 bg-slate-800 rounded-lg border border-slate-700 text-white text-sm" />
                <input type="text" name="tag2" value={card.tag2} onChange={handleInputChange} className="w-full p-3 bg-slate-800 rounded-lg border border-slate-700 text-white text-sm" />
              </div>
              <div className="flex items-center gap-4 p-3 bg-slate-800 rounded-lg border border-slate-700">
                <span className="text-sm text-slate-400">評価</span>
                <input type="range" name="rating" min="1" max="5" value={card.rating} onChange={handleInputChange} className="flex-grow h-2 bg-slate-700 rounded-lg appearance-none cursor-pointer accent-amber-500" />
                <span className="text-amber-400 font-bold">{card.rating}</span>
              </div>
            </div>
          </div>
          <textarea name="memo" value={card.memo} onChange={handleInputChange} className="w-full p-3 bg-slate-800 rounded-lg border border-slate-700 text-white h-24 resize-none"></textarea>
          <div className="flex justify-end gap-3 pt-4 border-t border-slate-800">
            <button type="button" onClick={onClose} className="px-5 py-2.5 bg-slate-800 text-slate-300 rounded-xl">キャンセル</button>
            <button type="submit" disabled={isUploading || isProcessingOcr} className="px-5 py-2.5 bg-cyan-600 text-white rounded-xl font-bold disabled:opacity-50">{isUploading ? '保存中...' : '変更を保存'}</button>
          </div>
        </form>
      </div>
    </div>
  );
};

// ======================================================================
// 4. Main App Component
// ======================================================================
function App() {
  // カスタムフックでロジック呼び出し
  const [toast, setToast] = useState(null);
  const showToast = useCallback((message, type = 'info') => setToast({ message, type }), []);

  const { user, isAdmin, loading, login, logout } = useAuth();
  const { runOcr, runImageEdit, isProcessingOcr } = useGemini(showToast);
  const { cards, addCard, updateCard, deleteCard, isUploading } = useCards(user, isAdmin, showToast, runImageEdit);

  // Local UI State
  const [searchTag, setSearchTag] = useState('');
  const [newCard, setNewCard] = useState({ name: '', company: '', department: '', position: '', email: '', phone: '', tag1: '', tag2: '', rating: 3, memo: '', imageFile: null, imageUrl: '' });
  const [editingCard, setEditingCard] = useState(null);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [currentView, setCurrentView] = useState('form');
  const [expandedImage, setExpandedImage] = useState(null);

  // Handlers
  const handleFormChange = (e, setFunc) => { const { name, value } = e.target; setFunc(p => ({ ...p, [name]: value })); };
  
  const handleFileChange = async (e, setFunc) => {
    if (e.target.files?.[0]) {
      const file = e.target.files[0];
      setFunc(p => ({ ...p, imageFile: file }));
      const res = await runOcr(file);
      if (res) setFunc(p => ({ ...p, ...res }));
    }
  };

  const handleAddCard = async (e) => {
    e.preventDefault();
    const success = await addCard(newCard);
    if (success) {
      setNewCard({ name: '', company: '', department: '', position: '', email: '', phone: '', tag1: '', tag2: '', rating: 3, memo: '', imageFile: null, imageUrl: '' });
      e.target.reset();
      setCurrentView('list');
    }
  };

  const handleUpdateCard = async (e) => {
    e.preventDefault();
    const success = await updateCard(editingCard);
    if (success) {
      setIsEditModalOpen(false);
      setEditingCard(null);
    }
  };

  // View Logic
  if (loading) return <div className="flex items-center justify-center min-h-screen bg-slate-950 text-cyan-500"><LoadingSpinner text="Loading..." /></div>;
  if (!user || !isAdmin) return (
    <div className="flex flex-col items-center justify-center min-h-screen bg-slate-950 text-white p-6">
      <h1 className="text-5xl font-bold mb-6 tracking-tight">名刺<span className="text-cyan-500">ナビ</span></h1>
      <button onClick={login} className="px-8 py-3 bg-gradient-to-r from-cyan-600 to-blue-600 text-white rounded-full font-bold">管理者ログイン (Google)</button>
      {!user && <p className="mt-6 text-xs text-slate-600">Secure access required.</p>}
      {user && !isAdmin && <p className="mt-6 text-sm text-red-400">アクセス権限がありません ({ADMIN_EMAIL} のみ)</p>}
    </div>
  );

  return (
    <div className="min-h-dvh bg-slate-950 text-slate-200 font-sans selection:bg-cyan-500/30 relative">
      <div className="fixed inset-0 z-0 bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-slate-900 via-slate-950 to-black pointer-events-none"></div>
      <div className="relative z-10 flex flex-col min-h-dvh">
        <Header user={user} onLogout={logout} title={currentView === 'list' ? '一覧' : '新規登録'} onLogoClick={() => setCurrentView('list')} />
        <main className="flex-grow max-w-4xl mx-auto px-4 pt-4 w-full">
          {currentView === 'form' && <CardForm newCard={newCard} onFormChange={handleFormChange} onFileChange={handleFileChange} onSubmit={handleAddCard} isUploading={isUploading} isProcessingOcr={isProcessingOcr} setNewCard={setNewCard} />}
          {currentView === 'list' && <CardList cards={cards} searchTag={searchTag} onSearchChange={setSearchTag} onEdit={(c) => { setEditingCard({ ...c, imageFile: null }); setIsEditModalOpen(true); }} onDelete={deleteCard} onImageClick={setExpandedImage} />}
        </main>
        <BottomNavigation currentView={currentView} setView={setCurrentView} />
      </div>
      {isEditModalOpen && editingCard && <EditModal card={editingCard} setCard={setEditingCard} onClose={() => { setIsEditModalOpen(false); setEditingCard(null); }} onSave={handleUpdateCard} isUploading={isUploading} isProcessingOcr={isProcessingOcr} onFileChange={handleFileChange} onFormChange={handleFormChange} />}
      {expandedImage && <ImageModal imageUrl={expandedImage} onClose={() => setExpandedImage(null)} />}
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
    </div>
  );
}

export default App;