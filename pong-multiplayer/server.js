const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const QRCode = require("qrcode");
const os = require("os");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 3000;

// Game configuratie
const CONFIG = {
  CANVAS_WIDTH: 800,
  CANVAS_HEIGHT: 600,
  PADDLE_CENTER: 300,
  PADDLE_STEP: 20,
  PADDLE_MIN: 40,
  PADDLE_MAX: 560,
  PADDLE_HEIGHT_MAX: 80,      // Originele hoogte
  PADDLE_HEIGHT_MIN: 40,      // Minimale hoogte (helft)
  BALL_INITIAL_SPEED: 3,
  BALL_MAX_SPEED: 6,          // Max snelheid limiet
  BALL_SIZE: 10,
  PADDLE_WIDTH: 10,
  PADDLE_X_LEFT: 20,
  PADDLE_X_RIGHT: 770,
  BALL_X_LEFT_THRESHOLD: 40,
  BALL_X_RIGHT_THRESHOLD: 760
};

// Game state
let game = {
  ball: { 
    x: CONFIG.CANVAS_WIDTH / 2, 
    y: CONFIG.CANVAS_HEIGHT / 2, 
    vx: CONFIG.BALL_INITIAL_SPEED, 
    vy: 1
  },
  paddles: { 
    left: CONFIG.PADDLE_CENTER, 
    right: CONFIG.PADDLE_CENTER 
  },
  paddleHeights: {
    left: CONFIG.PADDLE_HEIGHT_MAX,
    right: CONFIG.PADDLE_HEIGHT_MAX
  },
  score: { left: 0, right: 0 },
  gameStarted: false,
  waitingForPlayers: true
};

// Input tracking - accumuleer stappen van alle spelers
let inputs = { 
  left: 0,
  right: 0 
};

// Socket tracking - hoeveel spelers per team
let players = { left: new Set(), right: new Set() };

// Game loop control
let gameLoopInterval = null;

app.use(express.static("public"));

// Functie om SPECIFIEK de Ethernet IP te vinden (niet Tailscale!)
function getCorrectIP() {
  const interfaces = os.networkInterfaces();
  
  console.log("\n🔍 Beschikbare netwerk interfaces:");
  
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs) {
      if (addr.family === "IPv4" && !addr.internal) {
        console.log(`   ${name}: ${addr.address}`);
        
        // Sluit Tailscale uit, kies de "echte" adapter
        if (!name.toLowerCase().includes("tailscale")) {
          console.log(`   ✓ GEKOZEN: ${name} (${addr.address})`);
          return addr.address;
        }
      }
    }
  }
  
  return "localhost";
}

const correctIP = getCorrectIP();

// QR codes endpoint
app.get("/qr", async (req, res) => {
  try {
    const baseUrl = `http://${correctIP}:${PORT}`;
    
    const left = await QRCode.toDataURL(`${baseUrl}/controller.html?side=left`);
    const right = await QRCode.toDataURL(`${baseUrl}/controller.html?side=right`);
    
    res.json({ left, right });
  } catch (err) {
    console.error("QR generatie error:", err);
    res.status(500).json({ error: "QR generation failed" });
  }
});

// Functie om game status uit te zenden
function broadcastGameStatus() {
  io.emit("gameStatus", {
    gameStarted: game.gameStarted,
    waitingForPlayers: game.waitingForPlayers,
    leftPlayers: players.left.size,
    rightPlayers: players.right.size,
    message: getStatusMessage()
  });
}

// Functie voor status message
function getStatusMessage() {
  if (game.gameStarted) {
    return "🎮 GAME BEZIG!";
  }
  
  const leftReady = players.left.size > 0;
  const rightReady = players.right.size > 0;
  
  if (!leftReady && !rightReady) {
    return "⏳ Wacht op spelers...";
  }
  
  if (leftReady && !rightReady) {
    return `📍 Links team klaar (${players.left.size}) • Wacht op rechts team...`;
  }
  
  if (!leftReady && rightReady) {
    return `📍 Rechts team klaar (${players.right.size}) • Wacht op links team...`;
  }
  
  if (leftReady && rightReady) {
    return `✅ BEIDE TEAMS KLAAR! Links: ${players.left.size}, Rechts: ${players.right.size}`;
  }
  
  return "⏳ Wacht op spelers...";
}

// Functie om game te checken en eventueel starten
function checkAndStartGame() {
  const leftReady = players.left.size > 0;
  const rightReady = players.right.size > 0;
  
  if (leftReady && rightReady && !game.gameStarted) {
    // GAME STARTEN!
    startGame();
  } else if (!leftReady || !rightReady) {
    // GAME STOPPEN als een team leeg is
    if (game.gameStarted) {
      stopGame();
    }
  }
  
  broadcastGameStatus();
}

function startGame() {
  if (game.gameStarted) return;
  
  console.log("\n🎮 ═══════════════════════════════════════════");
  console.log("🎮 GAME GESTART!");
  console.log("🎮 Links team: " + players.left.size + " speler(s)");
  console.log("🎮 Rechts team: " + players.right.size + " speler(s)");
  console.log("🎮 ═══════════════════════════════════════════\n");
  
  game.gameStarted = true;
  game.waitingForPlayers = false;
  
  // Reset game state
  resetBall(1);
  game.score = { left: 0, right: 0 };
  inputs = { left: 0, right: 0 };
  
  // Start game loop als niet al actief
  if (!gameLoopInterval) {
    gameLoopInterval = setInterval(gameLoop, 1000 / 60);
  }
  
  broadcastGameStatus();
}

function stopGame() {
  console.log("\n⏸️ ═══════════════════════════════════════════");
  console.log("⏸️ GAME GESTOPT - EEN TEAM VERBROKEN");
  console.log("⏸️ ═══════════════════════════════════════════\n");
  
  game.gameStarted = false;
  game.waitingForPlayers = true;
  
  // Stop game loop
  if (gameLoopInterval) {
    clearInterval(gameLoopInterval);
    gameLoopInterval = null;
  }
  
  broadcastGameStatus();
}

// Socket.io connection handling
io.on("connection", (socket) => {
  console.log(`\n✓ Speler VERBONDEN: ${socket.id}`);

  socket.on("join", (side) => {
    if (side !== "left" && side !== "right") {
      console.warn(`❌ Ongeldige side: ${side}`);
      return;
    }
    socket.side = side;
    players[side].add(socket.id);
    
    console.log(`📍 ${side.toUpperCase()} team: ${players[side].size} speler(s) verbonden`);
    
    // Zorg dat paddle hoogte wordt aangepast
    updatePaddleHeights();
    
    // Check of game kan starten
    checkAndStartGame();
  });

  socket.on("move", (direction) => {
    if (!socket.side) {
      console.warn(`⚠️ Move van speler ${socket.id} zonder side info`);
      return;
    }
    
    // Alleen verwerken als game bezig is
    if (!game.gameStarted) {
      return;
    }
    
    // direction = -1 (omhoog) of 1 (omlaag)
    if (direction === -1 || direction === 1) {
      // ACCUMULEER de beweging
      inputs[socket.side] += direction * CONFIG.PADDLE_STEP;
      
      console.log(`📥 Move van ${socket.side} team (${direction > 0 ? "OMLAAG" : "OMHOOG"}): totaal offset = ${inputs[socket.side]}`);
    }
  });

  socket.on("disconnect", () => {
    if (socket.side) {
      players[socket.side].delete(socket.id);
      console.log(`✗ ${socket.side.toUpperCase()} team: ${players[socket.side].size} speler(s) overblijvend`);
      
      // Update paddle heights wanneer speler vertrekt
      updatePaddleHeights();
      
      // Check of game moet stoppen
      checkAndStartGame();
    }
    console.log(`✗ Speler VERBROKEN: ${socket.id}\n`);
  });

  socket.on("error", (error) => {
    console.error(`❌ Socket error (${socket.id}):`, error);
  });
});

// Pas paddle hoogte aan op basis van aantal spelers
function updatePaddleHeights() {
  const leftPlayers = players.left.size;
  const rightPlayers = players.right.size;
  
  const reductionPerPlayer = (CONFIG.PADDLE_HEIGHT_MAX - CONFIG.PADDLE_HEIGHT_MIN) / 2;
  
  game.paddleHeights.left = Math.max(
    CONFIG.PADDLE_HEIGHT_MIN,
    CONFIG.PADDLE_HEIGHT_MAX - (leftPlayers - 1) * reductionPerPlayer
  );
  
  game.paddleHeights.right = Math.max(
    CONFIG.PADDLE_HEIGHT_MIN,
    CONFIG.PADDLE_HEIGHT_MAX - (rightPlayers - 1) * reductionPerPlayer
  );
  
  console.log(`📏 Paddle heights: Left=${game.paddleHeights.left.toFixed(0)}px (${leftPlayers} spelers), Right=${game.paddleHeights.right.toFixed(0)}px (${rightPlayers} spelers)`);
}

function resetBall(direction) {
  game.ball.x = CONFIG.CANVAS_WIDTH / 2;
  game.ball.y = CONFIG.CANVAS_HEIGHT / 2;
  game.ball.vx = direction * CONFIG.BALL_INITIAL_SPEED;
  game.ball.vy = (Math.random() * 2) - 1;
}

// Speed limit enforcer
function limitBallSpeed(vx, vy) {
  const speed = Math.sqrt(vx * vx + vy * vy);
  
  if (speed > CONFIG.BALL_MAX_SPEED) {
    const ratio = CONFIG.BALL_MAX_SPEED / speed;
    return {
      vx: vx * ratio,
      vy: vy * ratio
    };
  }
  
  return { vx, vy };
}

let frameCount = 0;
let lastLoggedInputs = { left: 0, right: 0 };

// Game loop functie
function gameLoop() {
  frameCount++;
  
  let b = game.ball;
  
  // Paddle positie berekenen van geaccumuleerde inputs
  game.paddles.left = CONFIG.PADDLE_CENTER + inputs.left;
  game.paddles.right = CONFIG.PADDLE_CENTER + inputs.right;
  
  // Paddle grenzen enforcer
  game.paddles.left = Math.max(CONFIG.PADDLE_MIN, Math.min(CONFIG.PADDLE_MAX, game.paddles.left));
  game.paddles.right = Math.max(CONFIG.PADDLE_MIN, Math.min(CONFIG.PADDLE_MAX, game.paddles.right));

  // Debug: print elke 30 frames als input veranderd is
  if (frameCount % 30 === 0) {
    if (inputs.left !== lastLoggedInputs.left || inputs.right !== lastLoggedInputs.right) {
      console.log(`🎮 Frame ${frameCount}: Paddle positions - Left=${game.paddles.left.toFixed(0)}, Right=${game.paddles.right.toFixed(0)}`);
      lastLoggedInputs.left = inputs.left;
      lastLoggedInputs.right = inputs.right;
    }
  }

  // Bal beweging
  b.x += b.vx;
  b.y += b.vy;

  // Botsing met boven/onderkant - VOEG RANDOMNESS TOE
  if (b.y < 0) {
    b.y = -b.y;
    b.vy *= -1;
    b.vy += (Math.random() - 0.5) * 1;
    console.log(`🔄 Boven botsing - vx: ${b.vx.toFixed(2)}, vy: ${b.vy.toFixed(2)}`);
  }
  if (b.y > CONFIG.CANVAS_HEIGHT) {
    b.y = 2 * CONFIG.CANVAS_HEIGHT - b.y;
    b.vy *= -1;
    b.vy += (Math.random() - 0.5) * 1;
    console.log(`🔄 Onder botsing - vx: ${b.vx.toFixed(2)}, vy: ${b.vy.toFixed(2)}`);
  }

  // Botsing met linker paddle
  if (
    b.x < CONFIG.BALL_X_LEFT_THRESHOLD && 
    Math.abs(b.y - game.paddles.left) < (game.paddleHeights.left / 2)
  ) {
    b.vx = -Math.abs(b.vx) * 1.02;
    b.x = CONFIG.BALL_X_LEFT_THRESHOLD;
    
    const hitPosition = (b.y - game.paddles.left) / (game.paddleHeights.left / 2);
    const angleOffset = hitPosition * 1.5;
    const randomAdd = (Math.random() - 0.5) * 3;
    b.vy = b.vy * 0.8 + angleOffset * 2 + randomAdd;
    
    const limited = limitBallSpeed(b.vx, b.vy);
    b.vx = limited.vx;
    b.vy = limited.vy;
    
    console.log(`🏓 Linker paddle hit! vx: ${b.vx.toFixed(2)}, vy: ${b.vy.toFixed(2)}`);
  }

  // Botsing met rechter paddle
  if (
    b.x > CONFIG.BALL_X_RIGHT_THRESHOLD && 
    Math.abs(b.y - game.paddles.right) < (game.paddleHeights.right / 2)
  ) {
    b.vx = Math.abs(b.vx) * 1.02;
    b.x = CONFIG.BALL_X_RIGHT_THRESHOLD;
    
    const hitPosition = (b.y - game.paddles.right) / (game.paddleHeights.right / 2);
    const angleOffset = hitPosition * 1.5;
    const randomAdd = (Math.random() - 0.5) * 3;
    b.vy = b.vy * 0.8 + angleOffset * 2 + randomAdd;
    
    const limited = limitBallSpeed(b.vx, b.vy);
    b.vx = limited.vx;
    b.vy = limited.vy;
    
    console.log(`🏓 Rechter paddle hit! vx: ${b.vx.toFixed(2)}, vy: ${b.vy.toFixed(2)}`);
  }

  // Score: rechts scoort
  if (b.x < 0) {
    game.score.right++;
    console.log(`🎯 SCORE! ${game.score.left} - ${game.score.right} (Rechts scoort)`);
    resetBall(1);
  }

  // Score: links scoort
  if (b.x > CONFIG.CANVAS_WIDTH) {
    game.score.left++;
    console.log(`🎯 SCORE! ${game.score.left} - ${game.score.right} (Links scoort)`);
    resetBall(-1);
  }

  // Stuur game state naar alle clients
  io.emit("state", game);
}

process.on("uncaughtException", (err) => {
  console.error("Fatal error:", err);
});

// LUISTER OP CORRECT IP ADRES
server.listen(PORT, correctIP, () => {
  console.log("\n════════════════════════════════════════════");
  console.log("🎮 Pong Multiplayer Server");
  console.log("════════════════════════════════════════════");
  console.log(`📺 Display (projectie):    http://localhost:${PORT}`);
  console.log(`📱 QR codes:               http://${correctIP}:${PORT}/qr.html`);
  console.log(`🌐 Netwerk adres:          http://${correctIP}:${PORT}`);
  console.log("════════════════════════════════════════════\n");
  console.log("⏳ Wacht op spelers...\n");
});