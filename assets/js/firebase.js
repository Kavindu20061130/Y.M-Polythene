
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";

import {
  getFirestore
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

// Your Firebase configuration
const firebaseConfig = {
  apiKey: "AIzaSyAqI8u-bYZBPmzaQHKsBqhXSlrT-CEcJ1w",
  authDomain: "ym-polythene-pos.firebaseapp.com",
  projectId: "ym-polythene-pos",
  storageBucket: "ym-polythene-pos.firebasestorage.app",
  messagingSenderId: "715447273125",
  appId: "1:715447273125:web:a67995eeac26853e3eaf4c"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);

// Connect Firestore
const db = getFirestore(app);

// Export database connection
export { app, db };
