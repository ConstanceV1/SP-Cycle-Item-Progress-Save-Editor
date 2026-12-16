const { app, BrowserWindow, Menu, shell, dialog, ipcMain } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');

let mainWindow;
let editorServer;
let autoUpdater;
let updateTimer;
let creatingWindow = false;
const startupLog = path.join(app.getPath('userData'), 'startup.log');

function logStartup(message) {
  try {
    fs.mkdirSync(path.dirname(startupLog), { recursive: true });
    if (fs.existsSync(startupLog) && fs.statSync(startupLog).size > 256 * 1024) {
      fs.renameSync(startupLog, startupLog + '.previous');
    }
    fs.appendFileSync(startupLog, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch (error) {
    console.error('Could not write startup log:', error.message);
  }
}

function showStartupFailure(error) {
  logStartup('Startup failed: ' + error.message);
  dialog.showErrorBox('SP Cycle Editor could not open',
    `${error.message}\n\nSend this log to support if the problem continues.\n${startupLog}`);
}

logStartup(`Starting Editor ${app.getVersion()} on ${process.platform} ${process.arch}`);
app.on('child-process-gone', (_event, details) => {
  if (details.reason !== 'clean-exit') {
    logStartup(`${details.type} process exited: ${details.reason} (${details.exitCode})`);
  }
});

// Enable live reload for development
if (process.env.NODE_ENV === 'development') {
  try {
    require('electron-reload')(__dirname, {
      electron: path.join(__dirname, 'node_modules', '.bin', 'electron'),
      hardResetMethod: 'exit'
    });
  } catch (e) {
    // electron-reload not available, continue without it
  }
}

async function createWindow() {
  if (mainWindow || creatingWindow) return;
  creatingWindow = true;
  let window;
  try {
    if (!editorServer) {
      editorServer = await require('./server').startServer();
      editorServer.on('error', error => logStartup('Local server error: ' + error.message));
    }
    const serverUrl = `http://127.0.0.1:${editorServer.address().port}`;
    logStartup('Local server listening at ' + serverUrl);

    window = new BrowserWindow({
      width: 1400,
      height: 1000,
      minWidth: 1200,
      minHeight: 800,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: true,
        preload: path.join(__dirname, 'preload.js')
      },
      icon: getIconPath(),
      title: 'The Cycle: Reborn Save Editor',
      backgroundColor: '#131820',
      show: false,
      titleBarStyle: 'hidden',
      frame: false
    });
    mainWindow = window;
    window.on('closed', () => {
      mainWindow = null;
      clearTimeout(updateTimer);
    });
    window.webContents.setWindowOpenHandler(({ url }) => {
      openExternal(url);
      return { action: 'deny' };
    });
    window.webContents.on('will-navigate', (event, url) => {
      if (new URL(url).origin !== serverUrl) {
        event.preventDefault();
        openExternal(url);
      }
    });
    let loaded = false;
    window.webContents.on('render-process-gone', (_event, details) => {
      const error = new Error(`The editor display stopped (${details.reason}, code ${details.exitCode}).`);
      logStartup(error.message);
      if (loaded && !window.isDestroyed()) {
        showStartupFailure(error);
        window.close();
      }
    });

    await loadEditorPage(window, serverUrl);
    if (window.isDestroyed()) return;
    loaded = true;
    window.show();
    window.focus();
    logStartup('Editor window opened');

    if (!app.isPackaged && process.env.NODE_ENV === 'development') {
      window.webContents.openDevTools();
    }
    try {
      const AutoUpdater = require('./updater');
      autoUpdater ??= new AutoUpdater();
      if (app.isPackaged) {
        updateTimer = setTimeout(() => void autoUpdater.checkForUpdates(), 3000);
      }
    } catch (error) {
      logStartup('Update checker could not start: ' + error.message);
    }
  } catch (error) {
    if (!window || !window.isDestroyed()) {
      showStartupFailure(error);
      app.quit();
    }
  } finally {
    creatingWindow = false;
  }
}

async function loadEditorPage(window, serverUrl) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('The editor page did not load within 30 seconds.')), 30000);
  });
  try {
    await Promise.race([window.loadURL(serverUrl), timeout]);
  } finally {
    clearTimeout(timeoutId);
  }
}

function openExternal(url) {
  if (/^https?:\/\//i.test(url)) {
    shell.openExternal(url).catch(error => logStartup('Could not open an external link: ' + error.code));
  }
}

function getIconPath() {
  // Try to find icon in different locations
  const iconPaths = [
    path.join(__dirname, 'assets', 'icon.png'),
    path.join(__dirname, 'assets', 'icon.ico'),
    path.join(__dirname, 'icon.png'),
    path.join(__dirname, 'icon.ico'), path.join(__dirname,'spclogo.ico')
  ];

  for (const iconPath of iconPaths) {
    if (fs.existsSync(iconPath)) {
      return iconPath;
    }
  }

  return undefined; // Use default Electron icon
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    void createWindow();
    app.on('activate', () => void createWindow());
  }).catch(error => {
    showStartupFailure(error);
    app.quit();
  });
} else {
  app.quit();
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  editorServer?.close();
});

// Handle protocol for deep linking (optional)
app.setAsDefaultProtocolClient('cycle-frontier-editor');

// IPC handlers
ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

ipcMain.handle('show-save-dialog', async (event, options) => {
  const result = await dialog.showSaveDialog(mainWindow, options);
  return result;
});

ipcMain.handle('show-open-dialog', async (event, options) => {
  const result = await dialog.showOpenDialog(mainWindow, options);
  return result;
});

// Window control IPC handlers
ipcMain.handle('window-minimize', () => {
  if (mainWindow) {
    mainWindow.minimize();
  }
});

ipcMain.handle('window-maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.restore();
    } else {
      mainWindow.maximize();
    }
  }
});

ipcMain.handle('window-close', () => {
  if (mainWindow) {
    mainWindow.close();
  }
});

ipcMain.handle('window-is-maximized', () => {
  return mainWindow ? mainWindow.isMaximized() : false;
});

// Auto-updater IPC handlers
ipcMain.handle('check-for-updates', async () => {
  try {
    if (autoUpdater) {
      await autoUpdater.checkForUpdatesManually();
      return { success: true };
    } else {
      return { success: false, message: 'Auto-updater not initialized' };
    }
  } catch (error) {
    console.error('Error checking for updates:', error);
    return { success: false, message: error.message };
  }
});

ipcMain.handle('get-current-version', () => {
  return app.getVersion();
});

// Game launcher configuration storage
const gameConfigPath = path.join(__dirname, 'gameConfig.json');

function loadGameConfig() {
  try {
    if (fs.existsSync(gameConfigPath)) {
      const data = fs.readFileSync(gameConfigPath, 'utf8');
      return JSON.parse(data);
    }
  } catch (error) {
    console.error('Error loading game config:', error);
  }
  return { gamePath: null, serverPath: null };
}

function saveGameConfig(config) {
  try {
    fs.writeFileSync(gameConfigPath, JSON.stringify(config, null, 2));
    console.log('Game config saved:', config);
  } catch (error) {
    console.error('Error saving game config:', error);
  }
}

// Simplified game launcher IPC handlers
ipcMain.handle('launch-game', async () => {
  try {
    console.log('=== STARTING GAME LAUNCH ===');

    // Load saved configuration
    let gameConfig = loadGameConfig();
    console.log('Loaded config:', gameConfig);

    let gamePath = gameConfig.gamePath;
    let serverPath = gameConfig.serverPath;

    console.log('Initial paths:');
    console.log('  gamePath:', gamePath);
    console.log('  serverPath:', serverPath);

    // If no saved paths, try to get them from user
    if (!gamePath || !serverPath) {
      console.log('No saved paths, asking user...');

      // First, select the server API executable
      const serverResult = await dialog.showOpenDialog(mainWindow, {
        title: 'Select Prospect.Server.Api.exe',
        defaultPath: 'C:\\',
        filters: [{ name: 'Executable Files', extensions: ['exe'] }],
        properties: ['openFile']
      });

      if (serverResult.canceled || !serverResult.filePaths.length) {
        console.log('User cancelled server selection');
        return { success: false, message: 'Server executable not selected' };
      }

      serverPath = serverResult.filePaths[0];
      console.log('User selected server:', serverPath);

      // Then, select the game folder
      const folderResult = await dialog.showOpenDialog(mainWindow, {
        title: 'Select The Cycle Frontier game folder (contains Prospect folder)',
        defaultPath: 'C:\\',
        properties: ['openDirectory']
      });

      if (folderResult.canceled || !folderResult.filePaths.length) {
        console.log('User cancelled game folder selection');
        return { success: false, message: 'Game folder not selected' };
      }

      gamePath = folderResult.filePaths[0];
      console.log('User selected game folder:', gamePath);

      // Save both paths
      saveGameConfig({
        gamePath: gamePath,
        serverPath: serverPath
      });
    }

    // Build client path
    const clientPath = path.join(gamePath, 'Prospect', 'Binaries', 'Win64', 'Prospect.Client.Loader.exe');

    console.log('Final paths:');
    console.log('  serverPath:', serverPath);
    console.log('  clientPath:', clientPath);
    console.log('  gamePath:', gamePath);

    // Check that all files exist
    if (!fs.existsSync(serverPath)) {
      console.log('ERROR: Server not found at:', serverPath);
      return { success: false, message: `Server not found at: ${serverPath}` };
    }
    console.log('✓ Server exists');

    if (!fs.existsSync(clientPath)) {
      console.log('ERROR: Client not found at:', clientPath);
      return { success: false, message: `Client not found at: ${clientPath}` };
    }
    console.log('✓ Client exists');

    // Test simple command first
    console.log('Testing simple spawn...');
    try {
      const testProcess = spawn('cmd', ['/c', 'echo', 'test'], {
        detached: false,
        stdio: 'pipe'
      });

      testProcess.stdout.on('data', (data) => {
        console.log('Test output:', data.toString());
      });

      testProcess.on('close', (code) => {
        console.log('Test process closed with code:', code);
      });

      console.log('✓ Basic spawn works');
    } catch (error) {
      console.log('ERROR: Basic spawn failed:', error);
      return { success: false, message: `Basic spawn test failed: ${error.message}` };
    }

    // Try launching just the server first
    console.log('Attempting to launch server...');
    const serverDir = path.dirname(serverPath);
    console.log('Server directory:', serverDir);

    try {
      const serverProcess = spawn(serverPath, [], {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore'],
        shell: false,
        cwd: serverDir
      });

      console.log('Server spawn successful, PID:', serverProcess.pid);
      serverProcess.unref();

      // Wait a moment
      await new Promise(resolve => setTimeout(resolve, 2000));

      // Check if process is still running
      try {
        process.kill(serverProcess.pid, 0); // Test if process exists
        console.log('✓ Server process is running');
      } catch (e) {
        console.log('WARNING: Server process may have exited');
      }

    } catch (error) {
      console.log('ERROR launching server:', error);
      return { success: false, message: `Failed to start server: ${error.message}` };
    }

    // Try launching client
    console.log('Attempting to launch client...');

    try {
      const clientProcess = spawn(clientPath, [], {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore'],
        shell: false
      });

      console.log('Client spawn successful, PID:', clientProcess.pid);
      clientProcess.unref();

      // Check if process is still running
      setTimeout(() => {
        try {
          process.kill(clientProcess.pid, 0);
          console.log('✓ Client process is running');
        } catch (e) {
          console.log('WARNING: Client process may have exited');
        }
      }, 1000);

    } catch (error) {
      console.log('ERROR launching client:', error);
      return { success: false, message: `Failed to start client: ${error.message}` };
    }

    console.log('=== LAUNCH COMPLETE ===');
    return {
      success: true,
      message: 'Game launched successfully!'
    };

  } catch (error) {
    console.error('FATAL ERROR in launch-game:', error);
    return {
      success: false,
      message: `Fatal error: ${error.message}`
    };
  }
});

ipcMain.handle('configure-game-paths', async () => {
  try {
    // Delete saved config to force re-selection
    if (fs.existsSync(gameConfigPath)) {
      fs.unlinkSync(gameConfigPath);
    }

    // The next launch will prompt for folder selection
    return true;
  } catch (error) {
    console.error('Error clearing game config:', error);
    return false;
  }
});

ipcMain.handle('check-game-configured', async () => {
  try {
    const config = loadGameConfig();
    if (!config.gamePath || !config.serverPath) return false;

    // Verify the paths still exist and have the required files
    const clientPath = path.join(config.gamePath, 'Prospect', 'Binaries', 'Win64', 'Prospect.Client.Loader.exe');

    return fs.existsSync(config.serverPath) && fs.existsSync(clientPath);
  } catch (error) {
    console.error('Error checking game configuration:', error);
    return false;
  }
});

// Export for testing
module.exports = { app, createWindow };
