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
  PADDLE_HEIGHT_MAX: 100,
  PADDLE_HEIGHT_MIN: 30,
  BALL_INITIAL_SPEED: 3,
  BALL_MAX_SPEED: 6,
  BALL_SIZE: 10,
  PADDLE_WIDTH: 10,
  PADDLE_X_LEFT: 20,
  PADDLE_X_RIGHT: 770,
  BALL_X_LEFT_THRESHOLD: 40,
  BALL_X_RIGHT_THRESHOLD: 760,
  // Kanon configuratie
  CANNON_BULLET_SPEED: 5,
  CANNON_INITIAL_COOLDOWN: 120,
  CANNON_MIN_COOLDOWN: 10,
  CANNON_COOLDOWN_REDUCTION: 2,
  // Bal afwijking (0.5%)
  BALL_REFLECTION_RANDOMNESS: 0.005  // 0.5% afwijking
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
  paddleDamage: {
    left: 0,
    right: 0
  },
  score: { left: 0, right: 0 },
  gameStarted: false,
  waitingForPlayers: true,
  bullets: []
};

// Input tracking
let inputs = { 
  left: 0,
  right: 0 
};

// Socket tracking
let players = { left: new Set(), right: new Set() };
let playerActions = {};

// Game loop control
let gameLoopInterval = null;

// Punt timer
let roundStartTime = null;
let roundFrame = 0;

app.use(express.static("public"));

function getCorrectIP() {
  const interfaces = os.networkInterfaces();
  
  console.log("\n🔍 Beschikbare netwerk interfaces:");
  
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs) {
      if (addr.family === "IPv4" && !addr.internal) {
        console.log(`   ${name}: ${addr.address}`);
        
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

function broadcastGameStatus() {
  io.emit("gameStatus", {
    gameStarted: game.gameStarted,
    waitingForPlayers: game.waitingForPlayers,
    leftPlayers: players.left.size,
    rightPlayers: players.right.size,
    message: getStatusMessage()
  });
}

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

function checkAndStartGame() {
  const leftReady = players.left.size > 0;
  const rightReady = players.right.size > 0;
  
  if (leftReady && rightReady && !game.gameStarted) {
    startGame();
  } else if (!leftReady || !rightReady) {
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
  
  resetBall(1);
  game.score = { left: 0, right: 0 };
  game.paddleDamage = { left: 0, right: 0 };
  game.bullets = [];
  inputs = { left: 0, right: 0 };
  roundStartTime = Date.now();
  roundFrame = 0;
  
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
  
  if (gameLoopInterval) {
    clearInterval(gameLoopInterval);
    gameLoopInterval = null;
  }
  
  broadcastGameStatus();
}

io.on("connection", (socket) => {
  console.log(`\n✓ Speler VERBONDEN: ${socket.id}`);
  playerActions[socket.id] = { cannonCooldown: 0 };

  socket.on("join", (side) => {
    if (side !== "left" && side !== "right") {
      console.warn(`❌ Ongeldige side: ${side}`);
      return;
    }
    socket.side = side;
    players[side].add(socket.id);
    
    console.log(`📍 ${side.toUpperCase()} team: ${players[side].size} speler(s) verbonden`);
    
    updatePaddleHeights();
    checkAndStartGame();
  });

  socket.on("move", (direction) => {
    if (!socket.side || !game.gameStarted) {
      return;
    }
    
    if (direction === -1 || direction === 1) {
      inputs[socket.side] += direction * CONFIG.PADDLE_STEP;
      console.log(`📥 Move van ${socket.side} team (${direction > 0 ? "OMLAAG" : "OMHOOG"}): totaal offset = ${inputs[socket.side]}`);
    }
  });

  socket.on("shoot", () => {
    if (!socket.side || !game.gameStarted) {
      return;
    }
    
    const action = playerActions[socket.id];
    if (!action.cannonCooldown || action.cannonCooldown <= 0) {
      const currentCooldown = getCurrentCannonCooldown();
      action.cannonCooldown = currentCooldown;
      
      const side = socket.side;
      const paddleY = side === "left" ? game.paddles.left : game.paddles.right;
      
      const bullet = {
        side: side,
        x: side === "left" ? CONFIG.PADDLE_X_LEFT + 15 : CONFIG.PADDLE_X_RIGHT - 15,
        y: paddleY,
        vx: side === "left" ? CONFIG.CANNON_BULLET_SPEED : -CONFIG.CANNON_BULLET_SPEED
      };
      
      game.bullets.push(bullet);
      console.log(`🔫 ${side.toUpperCase()} schiet kogel af!`);
    }
  });

  socket.on("disconnect", () => {
    if (socket.side) {
      players[socket.side].delete(socket.id);
      console.log(`✗ ${socket.side.toUpperCase()} team: ${players[socket.side].size} speler(s) overblijvend`);
      
      updatePaddleHeights();
      checkAndStartGame();
    }
    delete playerActions[socket.id];
    console.log(`✗ Speler VERBROKEN: ${socket.id}\n`);
  });

  socket.on("error", (error) => {
    console.error(`❌ Socket error (${socket.id}):`, error);
  });
});

function getCurrentCannonCooldown() {
  if (!roundStartTime) {
    return CONFIG.CANNON_INITIAL_COOLDOWN;
  }
  
  const elapsedSeconds = Math.floor((Date.now() - roundStartTime) / 1000);
  const reductionFrames = elapsedSeconds * CONFIG.CANNON_COOLDOWN_REDUCTION;
  const cooldown = Math.max(CONFIG.CANNON_MIN_COOLDOWN, CONFIG.CANNON_INITIAL_COOLDOWN - reductionFrames);
  
  return cooldown;
}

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
  
  game.paddleDamage = { left: 0, right: 0 };
  game.bullets = [];
  
  for (const socketId in playerActions) {
    playerActions[socketId].cannonCooldown = 0;
  }
  
  roundStartTime = Date.now();
  roundFrame = 0;
}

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

function gameLoop() {
  frameCount++;
  roundFrame++;
  
  // Update cooldowns
  for (const socketId in playerActions) {
    if (playerActions[socketId].cannonCooldown > 0) {
      playerActions[socketId].cannonCooldown--;
    }
  }
  
  let b = game.ball;
  
  game.paddles.left = CONFIG.PADDLE_CENTER + inputs.left;
  game.paddles.right = CONFIG.PADDLE_CENTER + inputs.right;
  
  game.paddles.left = Math.max(CONFIG.PADDLE_MIN, Math.min(CONFIG.PADDLE_MAX, game.paddles.left));
  game.paddles.right = Math.max(CONFIG.PADDLE_MIN, Math.min(CONFIG.PADDLE_MAX, game.paddles.right));

  // Update bullets
  for (let i = game.bullets.length - 1; i >= 0; i--) {
    const bullet = game.bullets[i];
    bullet.x += bullet.vx;
    
    if (bullet.x < 0 || bullet.x > CONFIG.CANVAS_WIDTH) {
      game.bullets.splice(i, 1);
      continue;
    }
    
    let targetSide = bullet.side === "left" ? "right" : "left";
    let targetPaddle = game.paddles[targetSide];
    let targetHeight = game.paddleHeights[targetSide];
    
    const checkX = bullet.side === "left" ? CONFIG.PADDLE_X_RIGHT : CONFIG.PADDLE_X_LEFT;
    
    if (
      Math.abs(bullet.x - checkX) < 10 &&
      Math.abs(bullet.y - targetPaddle) < (targetHeight / 2)
    ) {
      game.paddleDamage[targetSide] += 10;
      if (game.paddleDamage[targetSide] > 100) {
        game.paddleDamage[targetSide] = 100;
      }
      
      console.log(`💥 Kogel raakt ${targetSide} paddle! Damage: ${game.paddleDamage[targetSide]}/100`);
      
      game.bullets.splice(i, 1);
    }
  }

  if (frameCount % 30 === 0) {
    if (inputs.left !== lastLoggedInputs.left || inputs.right !== lastLoggedInputs.right) {
      console.log(`🎮 Frame ${frameCount}: Paddle positions - Left=${game.paddles.left.toFixed(0)}, Right=${game.paddles.right.toFixed(0)}`);
      lastLoggedInputs.left = inputs.left;
      lastLoggedInputs.right = inputs.right;
    }
  }

  b.x += b.vx;
  b.y += b.vy;

  // Botsing met boven/onderkant - NATUURLIJKE reflectie met 0.5% afwijking
  if (b.y < 0) {
    b.y = -b.y;
    b.vy *= -1;
    // Slechts 0.5% afwijking op random momenten
    if (Math.random() < 0.1) {  // 10% kans op afwijking
      b.vy *= (1 + (Math.random() - 0.5) * CONFIG.BALL_REFLECTION_RANDOMNESS);
    }
    console.log(`🔄 Boven botsing - vx: ${b.vx.toFixed(2)}, vy: ${b.vy.toFixed(2)}`);
  }
  if (b.y > CONFIG.CANVAS_HEIGHT) {
    b.y = 2 * CONFIG.CANVAS_HEIGHT - b.y;
    b.vy *= -1;
    // Slechts 0.5% afwijking op random momenten
    if (Math.random() < 0.1) {  // 10% kans op afwijking
      b.vy *= (1 + (Math.random() - 0.5) * CONFIG.BALL_REFLECTION_RANDOMNESS);
    }
    console.log(`🔄 Onder botsing - vx: ${b.vx.toFixed(2)}, vy: ${b.vy.toFixed(2)}`);
  }

  // Botsing met linker paddle
  if (
    b.x < CONFIG.BALL_X_LEFT_THRESHOLD && 
    Math.abs(b.y - game.paddles.left) < (game.paddleHeights.left / 2) &&
    game.paddleDamage.left < 90
  ) {
    b.vx *= -1.02;
    b.x = CONFIG.BALL_X_LEFT_THRESHOLD;
    
    // Natuurlijke reflectie: waar je raakt bepaalt de hoek
    const hitPosition = (b.y - game.paddles.left) / (game.paddleHeights.left / 2); // -1 tot 1
    const angleOffset = hitPosition * 1.5;
    
    // Voeg slechts 0.5% afwijking toe op random momenten
    let vy_add = angleOffset * 2;
    if (Math.random() < 0.1) {  // 10% kans op afwijking
      vy_add *= (1 + (Math.random() - 0.5) * CONFIG.BALL_REFLECTION_RANDOMNESS);
    }
    b.vy = b.vy * 0.8 + vy_add;
    
    const limited = limitBallSpeed(b.vx, b.vy);
    b.vx = limited.vx;
    b.vy = limited.vy;
    
    console.log(`🏓 Linker paddle hit! vx: ${b.vx.toFixed(2)}, vy: ${b.vy.toFixed(2)}`);
  }

  // Botsing met rechter paddle
  if (
    b.x > CONFIG.BALL_X_RIGHT_THRESHOLD && 
    Math.abs(b.y - game.paddles.right) < (game.paddleHeights.right / 2) &&
    game.paddleDamage.right < 90
  ) {
    b.vx *= -1.02;
    b.x = CONFIG.BALL_X_RIGHT_THRESHOLD;
    
    // Natuurlijke reflectie: waar je raakt bepaalt de hoek
    const hitPosition = (b.y - game.paddles.right) / (game.paddleHeights.right / 2); // -1 tot 1
    const angleOffset = hitPosition * 1.5;
    
    // Voeg slechts 0.5% afwijking toe op random momenten
    let vy_add = angleOffset * 2;
    if (Math.random() < 0.1) {  // 10% kans op afwijking
      vy_add *= (1 + (Math.random() - 0.5) * CONFIG.BALL_REFLECTION_RANDOMNESS);
    }
    b.vy = b.vy * 0.8 + vy_add;
    
    const limited = limitBallSpeed(b.vx, b.vy);
    b.vx = limited.vx;
    b.vy = limited.vy;
    
    console.log(`🏓 Rechter paddle hit! vx: ${b.vx.toFixed(2)}, vy: ${b.vy.toFixed(2)}`);
  }

  // Score checks
  if (b.x < 0) {
    game.score.right++;
    console.log(`🎯 SCORE! ${game.score.left} - ${game.score.right} (Rechts scoort)`);
    resetBall(1);
  }

  if (b.x > CONFIG.CANVAS_WIDTH) {
    game.score.left++;
    console.log(`🎯 SCORE! ${game.score.left} - ${game.score.right} (Links scoort)`);
    resetBall(-1);
  }

  io.emit("state", game);
}

process.on("uncaughtException", (err) => {
  console.error("Fatal error:", err);
});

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