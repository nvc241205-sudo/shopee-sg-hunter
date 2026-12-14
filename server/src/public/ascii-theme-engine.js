/* ==========================================================================
   SHOPEE SG HUNTER — LIVE ASCII WALLPAPER & 118-THEME STUDIO ENGINE
   Integrates 110 procedural/custom ASCII scenes (drawAsciiScene) + 8 solid themes
   with 28-FPS delta throttling, auto-pause on hidden tab, and WCAG contrast guard.
   ========================================================================== */
(function () {
  'use strict';

  const PREF_KEY = 'sg_ascii_theme_prefs_v3';

  // 8 Solid High-Contrast Themes (0% CPU, zero animation)
  const SOLID_THEMES = [
    { id: 'solid:light', solidKey: 'light', name: 'Product UI Light (Sáng)', light: true, bg: '#f8fafc', accent: '#2563eb' },
    { id: 'solid:shopee', solidKey: 'shopee', name: 'Cam Shopee', light: true, bg: '#fff1ed', accent: '#d9381e' },
    { id: 'solid:emerald', solidKey: 'emerald', name: 'Xanh Ngọc Tài Chính', light: true, bg: '#e6f4ee', accent: '#047857' },
    { id: 'solid:sand', solidKey: 'sand', name: 'Giấy Ấm Dịu Mắt', light: true, bg: '#f5f2eb', accent: '#9a3412' },
    { id: 'solid:dark', solidKey: 'dark', name: 'Stageshow Carbon (Tối)', light: false, bg: '#111113', accent: '#3b82f6' },
    { id: 'solid:oled', solidKey: 'oled', name: 'Đen Tuyền OLED', light: false, bg: '#09090b', accent: '#6366f1' },
    { id: 'solid:nord', solidKey: 'nord', name: 'Đại Dương Nord', light: false, bg: '#0d1620', accent: '#0284c7' },
    { id: 'solid:mocha', solidKey: 'mocha', name: 'Tím Mocha', light: false, bg: '#181825', accent: '#7c3aed' },
  ];

  // 110 ASCII Wallpaper Themes from antigravity-ascii-wallpapers
  const ASCII_THEMES = [
    {id:'clouds',name:'Cloud Drift',light:true,sky:'#b4d9ee',floor:'#cceaf8',beam:'#62b9f1',chrome:'#b7e1f3',panel:'#f1faff',card:'#f0faff',fg:'#203645',muted:'#476475',border:'#9bbdce',accent:'#367ca6',ink:'#fffef7',glyph:'#648798'},
    {id:'custom',name:'Ảnh / Video Của Bạn',light:false,custom:true,sky:'#0b0f16',floor:'#05070b',beam:'#61708c',chrome:'#0d111a',panel:'#111622',card:'#1a2233',fg:'#eef2f9',muted:'#94a3b8',border:'#2d3952',accent:'#8d9cb8',ink:'#eef2f9',glyph:'#262b36'},
    {id:'aurora',name:'Aurora',light:false,sky:'#061220',floor:'#0d2233',beam:'#1f6b62',chrome:'#0a1724',panel:'#0b1826',card:'#16283a',fg:'#e9f4f2',muted:'#a9c4c4',border:'#35506a',accent:'#7cf2b4',ink:'#7cf2b4',glyph:'#10202e'},
    {id:'lagoon',name:'Honu Lagoon',light:false,sky:'#286f70',floor:'#084d63',beam:'#45e0d9',chrome:'#1d6666',panel:'#103c45',card:'#225560',fg:'#effaf6',muted:'#bfdfdb',border:'#49868a',accent:'#a2e2c2',ink:'#e3dcaa',glyph:'#375957'},
    {id:'koi',name:'Koi Pond',light:false,sky:'#315c4f',floor:'#1c493e',beam:'#8ce2bd',chrome:'#2d584b',panel:'#193d34',card:'#315b4e',fg:'#f0f7e9',muted:'#c2d8c3',border:'#638c71',accent:'#dfc890',ink:'#ead0a1',glyph:'#475e39'},
    {id:'jelly',name:'Jellyfish',light:false,sky:'#0c2e3e',floor:'#07111f',beam:'#286db0',chrome:'#0b2c3e',panel:'#0b1520',card:'#172b39',fg:'#edf1f7',muted:'#b6c6d6',border:'#42566e',accent:'#e8a7d0',ink:'#bca5d2',glyph:'#2d3148'},
    {id:'boats',name:'Paper Boats',light:true,sky:'#badbd5',floor:'#d4e8df',beam:'#7ebdc1',chrome:'#c4dfd8',panel:'#f2faf5',card:'#f0f8f3',fg:'#263f3b',muted:'#49665e',border:'#a0bdb2',accent:'#3e7a71',ink:'#fffef2',glyph:'#69887c'},
    {id:'sakura',name:'Sakura',light:true,sky:'#f6dfe7',floor:'#fbeef2',beam:'#f3b8cc',chrome:'#f4dbe4',panel:'#fff7fa',card:'#fff4f7',fg:'#4a2d38',muted:'#7a5866',border:'#e2b8c7',accent:'#c2557d',ink:'#ffffff',glyph:'#a1576f'},
    {id:'fireflies',name:'Fireflies',light:false,sky:'#071a17',floor:'#102b21',beam:'#1b493a',chrome:'#0a1c17',panel:'#0b1b15',card:'#172c22',fg:'#f0f2df',muted:'#b9c8ad',border:'#425e48',accent:'#d5e59d',ink:'#d6df9c',glyph:'#374c2c'},
    {id:'moon',name:'Moonlit',light:false,sky:'#090c1a',floor:'#1e2c60',beam:'#263f91',chrome:'#101528',panel:'#0d1224',card:'#1e263c',fg:'#edf0fa',muted:'#bdc6df',border:'#465375',accent:'#ddd8ad',ink:'#8b9bc8',glyph:'#212943'},
    {id:'dunes',name:'Ember Dunes',light:false,sky:'#2b1534',floor:'#8a4a32',beam:'#c86a3e',chrome:'#231228',panel:'#1f1024',card:'#352032',fg:'#fbeadb',muted:'#d8b8a4',border:'#6a4352',accent:'#ffb46b',ink:'#ffd9a8',glyph:'#3a1f22'},
    {id:'rain',name:'Night Rain',light:false,sky:'#0a1120',floor:'#141d31',beam:'#24365a',chrome:'#0c1322',panel:'#0d1424',card:'#1a2438',fg:'#e8eef8',muted:'#aebbd2',border:'#3a4a68',accent:'#ffd27a',ink:'#8fb4e6',glyph:'#0d1526'},
    {id:'snow',name:'Snowfall',light:true,sky:'#c7d9e8',floor:'#eef4f9',beam:'#ffffff',chrome:'#d6e4ef',panel:'#f6fafd',card:'#f3f8fc',fg:'#1f3242',muted:'#4b6275',border:'#a9bfd0',accent:'#3a6f96',ink:'#ffffff',glyph:'#5e7d94'},
    {id:'lanterns',name:'Sky Lanterns',light:false,sky:'#0b1030',floor:'#141a40',beam:'#3a3470',chrome:'#0c1028',panel:'#0d1230',card:'#1b2146',fg:'#f4eee4',muted:'#c2bccf',border:'#3d4170',accent:'#ffb35c',ink:'#ffcf8a',glyph:'#1c1a3a'},
    {id:'meadow',name:'Windy Meadow',light:true,sky:'#cfe9f3',floor:'#dcefd0',beam:'#9fd38a',chrome:'#d4ebde',panel:'#f6fbf2',card:'#f3f9ee',fg:'#213a24',muted:'#4b6a4c',border:'#a9c9a0',accent:'#3f7f3a',ink:'#ffffff',glyph:'#5e8a52'},
    {id:'galaxy',name:'Spiral Galaxy',light:false,sky:'#06051a',floor:'#0e0a26',beam:'#3a2a7a',chrome:'#09071c',panel:'#0a081e',card:'#181436',fg:'#eeeaff',muted:'#b8b0d8',border:'#3c3570',accent:'#b9a3ff',ink:'#cbbcff',glyph:'#141030'},
    {id:'bamboo',name:'Bamboo Grove',light:true,sky:'#dcebdc',floor:'#e8f1e0',beam:'#b5d6a5',chrome:'#dbe9d6',panel:'#f6faf2',card:'#f2f8ee',fg:'#1f3520',muted:'#4d6a4a',border:'#a7c4a0',accent:'#3e7a36',ink:'#f4fbef',glyph:'#5f8754'},
    {id:'code',name:'Digital Rain',light:false,sky:'#020b06',floor:'#04140b',beam:'#0f5a2a',chrome:'#030d07',panel:'#04110a',card:'#0c2214',fg:'#d9ffe4',muted:'#8fc9a2',border:'#1f5a34',accent:'#5dff8a',ink:'#5dff8a',glyph:'#062a12'},
    {id:'tide',name:'Morning Tide',light:true,sky:'#fbe2d0',floor:'#cfe6ea',beam:'#ffd2b0',chrome:'#f5e0d4',panel:'#fffaf6',card:'#fdf6f0',fg:'#2a3440',muted:'#5a6670',border:'#d9c3b5',accent:'#2f7f95',ink:'#ffffff',glyph:'#7a8f99'},
    {id:'autumn',name:'Autumn Leaves',light:true,sky:'#f6e3c8',floor:'#efd3b0',beam:'#f0b070',chrome:'#f2dcc0',panel:'#fff8ef',card:'#fdf3e6',fg:'#3a2416',muted:'#6e5040',border:'#ddb994',accent:'#c0502a',ink:'#fff6e8',glyph:'#9a6040'},
    {id:'alpine',name:'Alpine Dawn',light:true,sky:'#d6cfee',floor:'#f8e2d4',beam:'#f3c9c6',chrome:'#e2d9f0',panel:'#fbf8ff',card:'#f7f3fd',fg:'#2a2545',muted:'#5a5478',border:'#c4b9de',accent:'#6a5aa8',ink:'#ffffff',glyph:'#8a80b4'},
    {id:'retro',name:'Retro Sunset',light:false,sky:'#0d0221',floor:'#1a0630',beam:'#7a1f8a',chrome:'#10032a',panel:'#10042a',card:'#22104a',fg:'#fbeaff',muted:'#d0b4e0',border:'#5a2a7a',accent:'#ff5ad8',ink:'#ff7ad8',glyph:'#2a0a3a'},
    {id:'lava',name:'Lava Lamp',light:false,sky:'#1a0726',floor:'#3a0d22',beam:'#8a2a3a',chrome:'#16061e',panel:'#170620',card:'#2c1230',fg:'#ffeede',muted:'#d8b4b4',border:'#5e2a44',accent:'#ff9a3c',ink:'#ffb070',glyph:'#2a0a18'},
    {id:'catnap',name:'Starry Catnap',light:false,sky:'#070a24',floor:'#1a1a50',beam:'#4b3fb0',chrome:'#0a0c28',panel:'#0b0e2a',card:'#1b1e44',fg:'#f1eeff',muted:'#bfbcdc',border:'#3f4078',accent:'#f0a95e',ink:'#ffc88a',glyph:'#1b1f4a'},
    {id:'supercell',name:'Supercell',light:false,sky:'#262a18',floor:'#3a3820',beam:'#8a8a4a',chrome:'#22261a',panel:'#262a1c',card:'#363a26',fg:'#f6f4dc',muted:'#c8c6a0',border:'#5a5e3a',accent:'#ecd070',ink:'#f4f0b0',glyph:'#383c22'},
    {id:'vents',name:'Black Smokers',light:false,sky:'#040303',floor:'#140a08',beam:'#6a2a14',chrome:'#080505',panel:'#0a0706',card:'#1a1412',fg:'#fff2e6',muted:'#c8b4a8',border:'#3a2a24',accent:'#ff8a3a',ink:'#ffb040',glyph:'#1e1614'},
    {id:'candles',name:'Candlelight',light:false,sky:'#120804',floor:'#2e1a0c',beam:'#6a4018',chrome:'#140a05',panel:'#170c06',card:'#2a1a0e',fg:'#fff4e0',muted:'#d4bc98',border:'#4e3418',accent:'#ffc878',ink:'#ffd474',glyph:'#2a1a0e'},
    {id:'neon',name:'Neon Alley',light:false,sky:'#05030c',floor:'#120a20',beam:'#6a2aa0',chrome:'#08050f',panel:'#0a0614',card:'#1a1230',fg:'#f6eeff',muted:'#c4b4e0',border:'#44306e',accent:'#ff3fbf',ink:'#3ff0ff',glyph:'#150d24'},
    {id:'blackhole',name:'Black Hole',light:false,sky:'#04020a',floor:'#0a0614',beam:'#5a2a4a',chrome:'#06040c',panel:'#080610',card:'#18121e',fg:'#fff4e8',muted:'#cdb8b0',border:'#3e2a3a',accent:'#ffc46a',ink:'#ffc46a',glyph:'#120a12'},
    {id:'volcano',name:'Volcano',light:false,sky:'#0c0610',floor:'#2a0e10',beam:'#8a2a1a',chrome:'#100810',panel:'#120a12',card:'#261418',fg:'#ffeee2',muted:'#d4b4a8',border:'#5a2e2a',accent:'#ffa040',ink:'#ffa040',glyph:'#1e0e10'},
    {id:'starry',name:'Swirling Night',light:false,sky:'#10245e',floor:'#0c1838',beam:'#24458e',chrome:'#0e1e4a',panel:'#10204e',card:'#1c3266',fg:'#f6f4e0',muted:'#bccae8',border:'#3a5aa0',accent:'#ffd84a',ink:'#ffd84a',glyph:'#24458e'},
    {id:'radar',name:'Radar Scope',light:false,sky:'#0c0702',floor:'#160c03',beam:'#6a4612',chrome:'#0e0803',panel:'#110a04',card:'#22160a',fg:'#fff2c4',muted:'#d4b880',border:'#4a3210',accent:'#ffc24a',ink:'#ffc24a',glyph:'#2e1e08'},
    {id:'saturn',name:'Ice Giant',light:false,sky:'#020a12',floor:'#05182a',beam:'#145a7a',chrome:'#030c16',panel:'#04101c',card:'#0e2030',fg:'#effdff',muted:'#a8d4e2',border:'#1e4a62',accent:'#6cd0e6',ink:'#b4f0fa',glyph:'#0e2a3e'},
    {id:'kelp',name:'Kelp Forest',light:false,sky:'#2a6e9e',floor:'#061c3a',beam:'#14385a',chrome:'#0a2440',panel:'#0c2846',card:'#163a5c',fg:'#eef6ff',muted:'#a8c4dc',border:'#2e5478',accent:'#f0cc64',ink:'#d4a83c',glyph:'#14385a'},
    {id:'glitch',name:'Signal Glitch',light:false,sky:'#050508',floor:'#0a0a12',beam:'#34344a',chrome:'#07070c',panel:'#09090e',card:'#18181f',fg:'#ffffff',muted:'#b4b4c8',border:'#34344a',accent:'#ff2a6a',ink:'#2af0ff',glyph:'#20202e'},
    {id:'peacock',name:'Peacock Feathers',light:false,sky:'#04100e',floor:'#081e1c',beam:'#14806e',chrome:'#06120f',panel:'#071613',card:'#102a26',fg:'#eefff6',muted:'#a4d4c4',border:'#1e5048',accent:'#f4d860',ink:'#38d0bc',glyph:'#0e3430'},
    {id:'blueprint',name:'Blueprint',light:false,sky:'#0f3c8c',floor:'#0a2c6c',beam:'#5a86d0',chrome:'#0d3478',panel:'#0e387e',card:'#1a4892',fg:'#ffffff',muted:'#cfe2ff',border:'#5a86d0',accent:'#ffd84a',ink:'#cfe2ff',glyph:'#2a5aa8'},
    {id:'stainedglass',name:'Stained Glass',light:false,sky:'#1e1814',floor:'#2a221c',beam:'#5a4c44',chrome:'#1a1511',panel:'#1e1814',card:'#2e2620',fg:'#fff4d0',muted:'#d4c4a8',border:'#4a3e34',accent:'#f0b02a',ink:'#f0b02a',glyph:'#3a302c'},
    {id:'inkwash',name:'Ink Wash',light:true,sky:'#f3eee2',floor:'#e9e2d2',beam:'#d8d2c4',chrome:'#ece6d8',panel:'#faf8f2',card:'#f3efe4',fg:'#1e1e1e',muted:'#5a5a58',border:'#cfc8b8',accent:'#c4302a',ink:'#ffffff',glyph:'#8e8e8e'},
    {id:'glacier',name:'Ice Cave',light:true,sky:'#d8ecf8',floor:'#cfe6f0',beam:'#aee0f6',chrome:'#d4eaf4',panel:'#f4fbff',card:'#eaf6fc',fg:'#123a54',muted:'#3e6680',border:'#9ccbe2',accent:'#1e88c8',ink:'#ffffff',glyph:'#5a8aa8'},
    {id:'balloons',name:'Hot Air Balloons',light:true,sky:'#f2c4dc',floor:'#eef4dc',beam:'#ffe2ee',chrome:'#f2dce6',panel:'#fffaf8',card:'#fdf2f4',fg:'#3a2a32',muted:'#6e5a64',border:'#e0c4d0',accent:'#e0508a',ink:'#ffffff',glyph:'#a07888'},
    {id:'reef',name:'Coral Reef',light:true,sky:'#6ad4e6',floor:'#c4eeee',beam:'#a8f0f4',chrome:'#bfe8ee',panel:'#f2fcfc',card:'#eaf8f8',fg:'#1e3a44',muted:'#486a74',border:'#9ccad2',accent:'#e0506a',ink:'#ffffff',glyph:'#5a8a94'},
    {id:'popart',name:'Pop Art',light:true,sky:'#fff4d4',floor:'#ffeec4',beam:'#ffe02a',chrome:'#fff0c8',panel:'#fffbec',card:'#fff6dc',fg:'#111111',muted:'#4a4a4a',border:'#111111',accent:'#ff2a2a',ink:'#ffffff',glyph:'#2a64ff'},
    {id:'cranes',name:'Paper Cranes',light:true,sky:'#e6ddf0',floor:'#fbf3e6',beam:'#f4c8d4',chrome:'#ece4ee',panel:'#fdfaff',card:'#f8f2f8',fg:'#3a2e3e',muted:'#6a5a6e',border:'#d4c4d8',accent:'#c8506e',ink:'#ffffff',glyph:'#8a7a8e'},
    {id:'tea',name:'Matcha',light:true,sky:'#f4f0e2',floor:'#e6dcc4',beam:'#c4dc84',chrome:'#ece6d4',panel:'#fbf9f0',card:'#f4efe0',fg:'#24201c',muted:'#5e5446',border:'#d4c8a8',accent:'#6e9a2e',ink:'#ffffff',glyph:'#8a7a5a'},
    {id:'oasis',name:'Desert Oasis',light:true,sky:'#f6d8a0',floor:'#f0d8a0',beam:'#ffe6b0',chrome:'#f2e0bc',panel:'#fffaee',card:'#fcf2de',fg:'#3a2c1a',muted:'#6e5a3e',border:'#dcc49a',accent:'#2e8a6a',ink:'#ffffff',glyph:'#9a8058'},
    {id:'lavender',name:'Lavender Fields',light:true,sky:'#ffd8c4',floor:'#e8cce8',beam:'#e4c4f0',chrome:'#f0dce6',panel:'#fdf8fc',card:'#f8eef6',fg:'#36283e',muted:'#685874',border:'#d6bed8',accent:'#8a5ac8',ink:'#ffffff',glyph:'#8a7a96'},
    {id:'windmills',name:'Windmills',light:true,sky:'#aeb4bf',floor:'#eeede6',beam:'#d9dce2',chrome:'#dcdee2',panel:'#f8f8f6',card:'#f0f0ec',fg:'#22262c',muted:'#50565e',border:'#b8bcc4',accent:'#e04a5a',ink:'#ffffff',glyph:'#6a707a'},
    {id:'island',name:'Island Palms',light:true,sky:'#7ccaf0',floor:'#2aa0c0',beam:'#a8e8f0',chrome:'#c4e6f2',panel:'#f2fbfe',card:'#eaf6fa',fg:'#16323e',muted:'#40606c',border:'#94c4d4',accent:'#1a8ab0',ink:'#ffffff',glyph:'#4e7a88'},
    {id:'opart',name:'Moire',light:true,sky:'#f7f7f3',floor:'#efefea',beam:'#dcdcd6',chrome:'#efefea',panel:'#fbfbf8',card:'#f2f2ee',fg:'#121212',muted:'#555555',border:'#cfcfc8',accent:'#e23a3a',ink:'#ffffff',glyph:'#444444'},
    {id:'zen',name:'Zen Garden',light:true,sky:'#f4ece0',floor:'#ece2d2',beam:'#e8dcc8',chrome:'#ece4d8',panel:'#fbf8f2',card:'#f6f0e6',fg:'#2e2a22',muted:'#625a4c',border:'#d4c8b4',accent:'#5a8a4a',ink:'#ffffff',glyph:'#8a8270'},
    {id:'winter',name:'Winter Cabin (Sáng)',light:true,sky:'#b8d4ec',floor:'#e6f1fa',beam:'#ffffff',chrome:'#cce0f2',panel:'#f4f9fd',card:'#eef6fc',fg:'#1a2d40',muted:'#4a647a',border:'#9db9d2',accent:'#2b6fa8',ink:'#ffffff',glyph:'#5c7d99'},
    {id:'christmas',name:'Christmas Eve',light:false,sky:'#07131a',floor:'#0d2224',beam:'#1e4d3a',chrome:'#09181e',panel:'#0a1a20',card:'#12282d',fg:'#f8f4ea',muted:'#b4c9be',border:'#2d5848',accent:'#e84a5f',ink:'#ffd97d',glyph:'#1a3832'},
    {id:'santa',name:"Santa's Sleigh",light:false,sky:'#060c24',floor:'#121b42',beam:'#384890',chrome:'#09102c',panel:'#0a1230',card:'#15204a',fg:'#f6f5ff',muted:'#b8c2e4',border:'#3a4880',accent:'#ff4d5a',ink:'#ffe699',glyph:'#1a2554'},
    {id:'cybergrid',name:'Cyber Synthwave',light:false,custom:true,sky:'#0a0618',floor:'#1f0b3a',beam:'#ff2e97',chrome:'#100822',panel:'#120a26',card:'#1b1038',fg:'#f5ecff',muted:'#b59ad6',border:'#4d2b78',accent:'#ff3ca6',ink:'#00f0ff',glyph:'#2a164a'},
    {id:'matrixrain',name:'Emerald Matrix',light:false,custom:true,sky:'#030a06',floor:'#06190e',beam:'#00e676',chrome:'#06110a',panel:'#07140c',card:'#0d2215',fg:'#dcffe9',muted:'#7ec49b',border:'#1b4f30',accent:'#00e676',ink:'#c8ffe0',glyph:'#0d2918'},
    {id:'biolum',name:'Biolum Waves',light:false,custom:true,sky:'#040c18',floor:'#082438',beam:'#1cc8e8',chrome:'#071424',panel:'#08182a',card:'#0e2840',fg:'#e4f8ff',muted:'#8ec0d6',border:'#1d4d6b',accent:'#38f6ff',ink:'#38f6ff',glyph:'#0d2236'},
    {id:'sakuranight',name:'Midnight Torii',light:false,custom:true,sky:'#0d0a1a',floor:'#1f102b',beam:'#e05c8a',chrome:'#120c20',panel:'#150e24',card:'#221536',fg:'#fdf0f5',muted:'#c49cb0',border:'#522c4a',accent:'#ff8fb8',ink:'#fff0e6',glyph:'#261433'},
    {id:'plasma',name:'Hyper Plasma',light:false,custom:true,sky:'#0c0818',floor:'#1a0f33',beam:'#9b5cff',chrome:'#110b22',panel:'#140d28',card:'#20153d',fg:'#f2eeff',muted:'#b3a3d9',border:'#443073',accent:'#3ee8ff',ink:'#ffd166',glyph:'#241744'},
    {id:'northernice',name:'Frozen Crystal',light:true,custom:true,sky:'#eef6fc',floor:'#d6e9f7',beam:'#7bc0eb',chrome:'#e3f0fa',panel:'#f6fbff',card:'#edf6fd',fg:'#1b354a',muted:'#4e6f87',border:'#a9cce3',accent:'#2c82b8',ink:'#ffffff',glyph:'#6e97b5'},
    {id:'campfire',name:'Ember Hearth',light:false,custom:true,sky:'#120b08',floor:'#24130b',beam:'#ff7b29',chrome:'#170e0a',panel:'#1b100b',card:'#291810',fg:'#fff2e6',muted:'#c7a48e',border:'#5c3422',accent:'#ff8c38',ink:'#ffe680',glyph:'#301a10'},
    {id:'nebula',name:'Deep Nebula',light:false,custom:true,sky:'#060714',floor:'#140b29',beam:'#7b4dff',chrome:'#090a1c',panel:'#0c0d24',card:'#161638',fg:'#eef1ff',muted:'#9ea5d1',border:'#34366e',accent:'#e848a8',ink:'#64e8ff',glyph:'#17193a'},
    {id:'matcha',name:'Matcha Steam',light:true,custom:true,sky:'#f4f1e6',floor:'#e7e2d0',beam:'#9ec288',chrome:'#ece8da',panel:'#faf8f0',card:'#f2eee2',fg:'#293323',muted:'#5d6b53',border:'#c8c4b0',accent:'#5a8a47',ink:'#ffffff',glyph:'#87967a'},
    {id:'vortex',name:'Tunnel Warp',light:false,custom:true,sky:'#050812',floor:'#0b1530',beam:'#38bdf8',chrome:'#080e1f',panel:'#0a1126',card:'#121d3b',fg:'#e8f3ff',muted:'#8ea8cc',border:'#243b6b',accent:'#38bdf8',ink:'#e0f2fe',glyph:'#142244'},
    {id:'obsidianpeaks',name:'Obsidian Peaks',light:false,custom:true,sky:'#040406',floor:'#0a0b10',beam:'#9ca8c4',chrome:'#07070a',panel:'#09090d',card:'#111218',fg:'#f0f2f7',muted:'#8c92a4',border:'#242733',accent:'#cfd8eb',ink:'#ffffff',glyph:'#171922'},
    {id:'tokyonight',name:'Tokyo Rain',light:false,custom:true,sky:'#070812',floor:'#120a1f',beam:'#ff2a7a',chrome:'#0b0b16',panel:'#0d0d1a',card:'#161429',fg:'#f4f0ff',muted:'#9e97bd',border:'#352a54',accent:'#ff3b88',ink:'#3df2ff',glyph:'#1c1833'},
    {id:'darkcherry',name:'Dark Cherry',light:false,custom:true,sky:'#0c0306',floor:'#1f0710',beam:'#c41e4a',chrome:'#12050a',panel:'#16060c',card:'#240a14',fg:'#fceef2',muted:'#c28c9c',border:'#541a2e',accent:'#e63965',ink:'#ff9eb5',glyph:'#290c17'},
    {id:'velvetblack',name:'Velvet Black',light:false,custom:true,sky:'#040405',floor:'#0a0a0d',beam:'#78788a',chrome:'#060608',panel:'#08080b',card:'#101014',fg:'#ededf2',muted:'#82828f',border:'#222229',accent:'#c8c4d4',ink:'#d8d8e4',glyph:'#14141a'},
    {id:'equalizer',name:'Neon Equalizer',light:false,custom:true,sky:'#06070d',floor:'#0e1120',beam:'#00f5d4',chrome:'#090b14',panel:'#0b0e1a',card:'#13182b',fg:'#eef7ff',muted:'#8ea3c2',border:'#24304d',accent:'#00f5d4',ink:'#070912',glyph:'#182038'},
    {id:'leafpulse',name:'Forest Pulse EQ',light:false,custom:true,sky:'#071208',floor:'#0f2410',beam:'#76c92c',chrome:'#09170a',panel:'#0c1c0d',card:'#132915',fg:'#f4faf4',muted:'#a3c4a3',border:'#2c542b',accent:'#82d936',ink:'#071208',glyph:'#1a361a'},
    {id:'acrylic',name:'Acrylic Glass',light:false,custom:true,sky:'#0c1210',floor:'#121c18',beam:'#9fd68a',chrome:'#101614',panel:'#111815',card:'#18221e',fg:'#f5faf7',muted:'#b4c9be',border:'#42594e',accent:'#8cd96c',ink:'#ffffff',glyph:'#2c3d35'},
    {id:'velvetnavy',name:'Velvet Midnight',light:false,custom:true,sky:'#040712',floor:'#0b142c',beam:'#6e8fe8',chrome:'#060a18',panel:'#080d1f',card:'#101936',fg:'#edf2ff',muted:'#8c9cc4',border:'#25345e',accent:'#7aa2ff',ink:'#d6e4ff',glyph:'#152042'},
    {id:'smokedgold',name:'Smoked Gold',light:false,custom:true,sky:'#090807',floor:'#17130e',beam:'#d9ae62',chrome:'#0d0b09',panel:'#110e0b',card:'#1c1712',fg:'#f7f1e6',muted:'#b0a189',border:'#423626',accent:'#e0b86c',ink:'#fff2d6',glyph:'#241d15'},
    {id:'midnightsage',name:'Midnight Sage',light:false,custom:true,sky:'#070d0a',floor:'#101f17',beam:'#76b88e',chrome:'#0a120e',panel:'#0d1712',card:'#15241c',fg:'#eef7f1',muted:'#94b3a0',border:'#284535',accent:'#84c49a',ink:'#dff5e6',glyph:'#182b21'},
    {id:'rosemauve',name:'Velvet Rose',light:false,custom:true,sky:'#11090e',floor:'#22121b',beam:'#d98ca8',chrome:'#150c12',panel:'#1a0f16',card:'#291722',fg:'#faf0f4',muted:'#bd96a8',border:'#522e42',accent:'#e8a3b8',ink:'#ffe8f0',glyph:'#301a28'},
    {id:'warmespresso',name:'Espresso Cream',light:false,custom:true,sky:'#0e0907',floor:'#1f140f',beam:'#cfa074',chrome:'#130c09',panel:'#170f0b',card:'#261913',fg:'#f8efe8',muted:'#b89f8e',border:'#4d3528',accent:'#d9a477',ink:'#fff0e3',glyph:'#2e1e17'},
    {id:'nordfrost',name:'Nord Frost',light:false,custom:true,sky:'#0d1117',floor:'#161f2b',beam:'#88c0d0',chrome:'#10151d',panel:'#141a24',card:'#1d2633',fg:'#eceff4',muted:'#9aa7b8',border:'#324154',accent:'#88c0d0',ink:'#e5f4f8',glyph:'#222d3d'},
    {id:'copperdusk',name:'Copper Dusk',light:false,custom:true,sky:'#110a07',floor:'#24140d',beam:'#e07f53',chrome:'#160d09',panel:'#1b100b',card:'#2b1912',fg:'#fcf0e8',muted:'#c49b87',border:'#593424',accent:'#e8875a',ink:'#ffe7d9',glyph:'#331d14'},
    {id:'kyotopaper',name:'Kyoto Washi',light:true,custom:true,sky:'#f5f2eb',floor:'#e9e4d8',beam:'#9db09f',chrome:'#eeeae0',panel:'#faf8f2',card:'#f2eee4',fg:'#262924',muted:'#61665d',border:'#cfc9bc',accent:'#4a6b52',ink:'#ffffff',glyph:'#8b8a7e'},
    {id:'lilacmist',name:'Lilac Haze',light:true,custom:true,sky:'#f3f0fa',floor:'#e5dff5',beam:'#a991e0',chrome:'#ece7f7',panel:'#f9f7fd',card:'#f0ebf9',fg:'#261e38',muted:'#635680',border:'#cdc2e6',accent:'#7c5cc4',ink:'#ffffff',glyph:'#8b7dad'},
    {id:'cobaltpulse',name:'Electric Cobalt',light:false,custom:true,sky:'#04081a',floor:'#0b1742',beam:'#4dc4ff',chrome:'#060c24',panel:'#08102e',card:'#101c4a',fg:'#ebf4ff',muted:'#8da8d9',border:'#253d82',accent:'#4dc4ff',ink:'#dff4ff',glyph:'#15255c'},
    {id:'lighthouse',name:'Stormy Lighthouse',light:false,custom:true,sky:'#070c18',floor:'#0d1d33',beam:'#ffd86b',chrome:'#0a1120',panel:'#0d1629',card:'#15233d',fg:'#f2f6ff',muted:'#94a8c7',border:'#2c4166',accent:'#ffd86b',ink:'#070c18',glyph:'#1c2d4a'},
    {id:'orbitstation',name:'Orbital Horizon',light:false,custom:true,sky:'#03050c',floor:'#091b38',beam:'#4db8ff',chrome:'#060914',panel:'#080e1c',card:'#101a30',fg:'#eef6ff',muted:'#8ea6c9',border:'#243a63',accent:'#5cd1ff',ink:'#03050c',glyph:'#162542'},
    {id:'forestcamp',name:'Pine Campfire',light:false,custom:true,sky:'#070d12',floor:'#101f18',beam:'#ff9640',chrome:'#0a1216',panel:'#0e181c',card:'#172629',fg:'#f7f4ec',muted:'#9eb3ad',border:'#2c4742',accent:'#ffa24d',ink:'#070d12',glyph:'#1a2e28'},
    {id:'deepwhale',name:'Abyssal Whale',light:false,custom:true,sky:'#040e1c',floor:'#072238',beam:'#48e0ff',chrome:'#061426',panel:'#081a30',card:'#0f2b4a',fg:'#e8f8ff',muted:'#88b6d1',border:'#1f4e73',accent:'#5ce6ff',ink:'#040e1c',glyph:'#102e4a'},
    {id:'nighttrain',name:'Midnight Express',light:false,custom:true,sky:'#090b1a',floor:'#16132b',beam:'#ffc857',chrome:'#0d0f21',panel:'#111329',card:'#1c1e3d',fg:'#f7f3eb',muted:'#a4a3c7',border:'#363766',accent:'#ffd066',ink:'#090b1a',glyph:'#23244a'},
    {id:'skyislands',name:'Floating Islands',light:true,custom:true,sky:'#cfeaff',floor:'#e8f5ff',beam:'#ffffff',chrome:'#d9efff',panel:'#f5fbff',card:'#ebf6ff',fg:'#1b3447',muted:'#4d6f87',border:'#a6cce6',accent:'#4e9c5a',ink:'#ffffff',glyph:'#6e98b5'},
    {id:'moonpagoda',name:'Moonlit Pagoda',light:false,custom:true,sky:'#0e0814',floor:'#1f1021',beam:'#ffbe55',chrome:'#130b1a',panel:'#180e20',card:'#261730',fg:'#fcf2e8',muted:'#bfa1b5',border:'#4f2f4d',accent:'#ffc466',ink:'#0e0814',glyph:'#2e1b38'},
    {id:'mantareef',name:'Manta Reef',light:false,custom:true,sky:'#041c24',floor:'#06333d',beam:'#45f0df',chrome:'#06232c',panel:'#082b36',card:'#0f3f4d',fg:'#e8fffc',muted:'#8cc7c4',border:'#1f5e69',accent:'#4df5e4',ink:'#041c24',glyph:'#104452'},
    {id:'cherrybridge',name:'Red Arch Bridge',light:false,custom:true,sky:'#0c0916',floor:'#171126',beam:'#e85a6b',chrome:'#100c1c',panel:'#140f24',card:'#1f1836',fg:'#fcf2f4',muted:'#b89fb0',border:'#473152',accent:'#ff6b7d',ink:'#0c0916',glyph:'#281d42'},
    {id:'cybercity',name:'Blade Runner 2049',light:false,custom:true,sky:'#1c0d06',floor:'#331508',beam:'#ff8c38',chrome:'#211008',panel:'#261209',card:'#381b0d',fg:'#fff3e6',muted:'#d1a282',border:'#66341c',accent:'#ff9642',ink:'#1a0b05',glyph:'#452212'},
    {id:'windmillvalley',name:'Sunset Windmills',light:false,custom:true,sky:'#1c0f1d',floor:'#381b22',beam:'#ff9e66',chrome:'#211222',panel:'#261426',card:'#381e30',fg:'#fff2ea',muted:'#cca2ad',border:'#633548',accent:'#ffad70',ink:'#1a0d1b',glyph:'#422338'},
    {id:'snowcabin',name:'Winter Cabin (Đêm)',light:false,custom:true,sky:'#09111f',floor:'#14233b',beam:'#ffd27a',chrome:'#0d1626',panel:'#101b2e',card:'#192a45',fg:'#f2f7ff',muted:'#9ab0cf',border:'#31496e',accent:'#ffd27a',ink:'#09111f',glyph:'#203557'},
    {id:'submarine',name:'Deep Submarine',light:false,custom:true,sky:'#041217',floor:'#06242b',beam:'#ffdd66',chrome:'#06181e',panel:'#081f26',card:'#0e3038',fg:'#e8fbff',muted:'#89b8c2',border:'#1f4f59',accent:'#ffe070',ink:'#041217',glyph:'#113842'},
    {id:'velvetemerald',name:'Velvet Emerald',light:false,custom:true,sky:'#030805',floor:'#07140c',beam:'#47c978',chrome:'#050c08',panel:'#07110b',card:'#0d1f14',fg:'#ebf7ef',muted:'#82ad91',border:'#1d402a',accent:'#52d984',ink:'#d9fae5',glyph:'#11291a'},
    {id:'crimsonmatrix',name:'Red Code',light:false,custom:true,sky:'#0a0305',floor:'#1a060b',beam:'#ff2e55',chrome:'#0f0508',panel:'#14060a',card:'#240b12',fg:'#ffe8ee',muted:'#c78394',border:'#541929',accent:'#ff3b62',ink:'#ffd1dc',glyph:'#2b0d15'},
    {id:'solarflare',name:'Solar Corona',light:false,custom:true,sky:'#0a0503',floor:'#1c0c06',beam:'#ffaa33',chrome:'#100805',panel:'#140a06',card:'#24120a',fg:'#fff5e6',muted:'#c7a082',border:'#59301a',accent:'#ffb84d',ink:'#0a0503',glyph:'#30170c'},
    {id:'hexpulse',name:'Cyber Hex Grid',light:false,custom:true,sky:'#07090f',floor:'#0e1324',beam:'#38e8ff',chrome:'#0a0d17',panel:'#0d111f',card:'#151c33',fg:'#edf6ff',muted:'#8fa3c7',border:'#273559',accent:'#38e8ff',ink:'#07090f',glyph:'#1b2440'},
    {id:'ivorysilk',name:'Ivory Minimal',light:true,custom:true,sky:'#f8f7f4',floor:'#efede8',beam:'#c8c4ba',chrome:'#f2f0eb',panel:'#fcfbf9',card:'#f4f2ed',fg:'#21201d',muted:'#69665e',border:'#d6d2c9',accent:'#4a4842',ink:'#ffffff',glyph:'#99958b'},
    {id:'willowsunset',name:'Weeping Sunset',light:false,custom:true,sky:'#1a0e29',floor:'#381a24',beam:'#ff964f',chrome:'#21112e',panel:'#261430',card:'#381d38',fg:'#fff3e8',muted:'#cfa3b0',border:'#66364c',accent:'#ff9f54',ink:'#170c21',glyph:'#45223d'},
    {id:'solarsystem',name:'Full Solar System',light:false,custom:true,sky:'#03050d',floor:'#080e1f',beam:'#ffbe4d',chrome:'#060914',panel:'#080c1a',card:'#10172e',fg:'#f2f5ff',muted:'#94a2c4',border:'#273459',accent:'#ffc45c',ink:'#03050d',glyph:'#162040'},
    {id:'mercury',name:'Mercury',light:false,custom:true,sky:'#060609',floor:'#121114',beam:'#c8bfb4',chrome:'#0a0a0d',panel:'#0e0e12',card:'#19181f',fg:'#f2f0ed',muted:'#9e9994',border:'#36333a',accent:'#d9cfc3',ink:'#060609',glyph:'#242229'},
    {id:'venus',name:'Venus',light:false,custom:true,sky:'#120b05',floor:'#261709',beam:'#f2b866',chrome:'#170e07',panel:'#1c1209',card:'#2e1d0e',fg:'#fff6e6',muted:'#cfa97e',border:'#5c3c1d',accent:'#ffca7a',ink:'#120b05',glyph:'#3b2511'},
    {id:'earth',name:'Earth',light:false,custom:true,sky:'#030814',floor:'#081a36',beam:'#4dc4ff',chrome:'#060e1f',panel:'#081329',card:'#102245',fg:'#edf7ff',muted:'#8fb4d9',border:'#234578',accent:'#5cd1ff',ink:'#030814',glyph:'#152d57'},
    {id:'mars',name:'Mars',light:false,custom:true,sky:'#120604',floor:'#290f09',beam:'#e86842',chrome:'#170806',panel:'#1c0b08',card:'#2e130d',fg:'#fff0eb',muted:'#cc9182',border:'#5e291e',accent:'#f27852',ink:'#120604',glyph:'#3d1911'},
    {id:'jupiter',name:'Jupiter',light:false,custom:true,sky:'#110a06',floor:'#24160e',beam:'#e09e67',chrome:'#160d09',panel:'#1b110b',card:'#2b1c12',fg:'#fcf3eb',muted:'#c4a289',border:'#573926',accent:'#eba871',ink:'#110a06',glyph:'#382316'},
    {id:'saturnplanet',name:'Saturn',light:false,custom:true,sky:'#0c0a06',floor:'#1c170d',beam:'#e8cc84',chrome:'#110e09',panel:'#15120b',card:'#241e13',fg:'#faf5e8',muted:'#bfb293',border:'#4d4129',accent:'#f0d590',ink:'#0c0a06',glyph:'#302819'},
    {id:'uranus',name:'Uranus',light:false,custom:true,sky:'#040e12',floor:'#0a2129',beam:'#7ce8f2',chrome:'#06141a',panel:'#081921',card:'#0f2b36',fg:'#ebfdff',muted:'#8ec4cc',border:'#215461',accent:'#8cf0fa',ink:'#040e12',glyph:'#133745'},
    {id:'neptune',name:'Neptune',light:false,custom:true,sky:'#030617',floor:'#08133d',beam:'#4d7cff',chrome:'#050a21',panel:'#070e2b',card:'#0e1b4a',fg:'#ebf1ff',muted:'#8ca2d9',border:'#223880',accent:'#5e8eff',ink:'#030617',glyph:'#142561'},
    {id:'antigravitylogo',name:'Antigravity Core',light:false,custom:true,sky:'#05080f',floor:'#0b1424',beam:'#52e8c8',chrome:'#080c17',panel:'#0a101f',card:'#121c33',fg:'#eef8ff',muted:'#90adc9',border:'#243c5e',accent:'#5cebd0',ink:'#05080f',glyph:'#172642'},
  ];

  const THEME_CAT_MAP = {
    custom:'scenes',clouds:'scenes',boats:'scenes',dunes:'scenes',rain:'scenes',snow:'scenes',lanterns:'scenes',meadow:'scenes',alpine:'scenes',supercell:'scenes',volcano:'scenes',glacier:'scenes',balloons:'scenes',oasis:'scenes',lavender:'scenes',windmills:'scenes',island:'scenes',zen:'scenes',candles:'scenes',tea:'scenes',neon:'scenes',retro:'scenes',catnap:'scenes',winter:'scenes',christmas:'scenes',santa:'scenes',obsidianpeaks:'scenes',tokyonight:'scenes',sakuranight:'scenes',campfire:'scenes',lighthouse:'scenes',forestcamp:'scenes',nighttrain:'scenes',skyislands:'scenes',moonpagoda:'scenes',cherrybridge:'scenes',cybercity:'scenes',windmillvalley:'scenes',snowcabin:'scenes',willowsunset:'scenes',
    lagoon:'sea',koi:'sea',jelly:'sea',tide:'sea',vents:'sea',kelp:'sea',reef:'sea',biolum:'sea',deepwhale:'sea',mantareef:'sea',submarine:'sea',
    sakura:'nature',fireflies:'nature',bamboo:'nature',autumn:'nature',peacock:'nature',cranes:'nature',darkcherry:'nature',matcha:'nature',northernice:'nature',
    solarsystem:'solarsystem',mercury:'solarsystem',venus:'solarsystem',earth:'solarsystem',mars:'solarsystem',jupiter:'solarsystem',saturnplanet:'solarsystem',uranus:'solarsystem',neptune:'solarsystem',
    aurora:'space',moon:'space',galaxy:'space',code:'space',blackhole:'space',starry:'space',radar:'space',saturn:'space',glitch:'space',blueprint:'space',cybergrid:'space',matrixrain:'space',nebula:'space',vortex:'space',orbitstation:'space',crimsonmatrix:'space',solarflare:'space',hexpulse:'space',antigravitylogo:'space',
    inkwash:'minimal',acrylic:'minimal',velvetblack:'minimal',velvetnavy:'minimal',velvetemerald:'minimal',smokedgold:'minimal',midnightsage:'minimal',rosemauve:'minimal',warmespresso:'minimal',nordfrost:'minimal',copperdusk:'minimal',kyotopaper:'minimal',lilacmist:'minimal',ivorysilk:'minimal',
    lava:'fx',stainedglass:'fx',popart:'fx',opart:'fx',equalizer:'fx',leafpulse:'fx',plasma:'fx',cobaltpulse:'fx',
  };

  const SEC_DEFS = [
    ['space', 'Không Gian & Sci-Fi'],
    ['solarsystem', 'Hệ Mặt Trời (Solar System)'],
    ['sea', 'Biển & Đại Dương'],
    ['nature', 'Thiên Nhiên & Hoa Lá'],
    ['scenes', 'Khung Cảnh Sống Động'],
    ['fx', 'Hiệu Ứng & Sóng Nhạc EQ'],
    ['minimal', 'Tối Giản & Kính Mờ'],
    ['solid', 'Màu Tĩnh Siêu Tốc (0% CPU)'],
  ];

  const THEME_TAGS = {
    custom:'upload anh video picture wallpaper custom background',
    aurora:'cuc quang northern lights green blue',
    koi:'ca chep ho ca pond fish',
    sakura:'hoa anh dao hong japan cherry blossom',
    catnap:'meo ngu sao starry cat moon',
    antigravitylogo:'logo agy arch neon sci-fi',
    solarsystem:'he mat troi planet sun orbit',
    earth:'trai dat planet blue',
    mars:'sao hoa red planet',
    saturnplanet:'sao tho rings planet',
    code:'ma tran matrix green code',
    matrixrain:'emerald matrix green code',
    crimsonmatrix:'red code matrix',
    cybercity:'blade runner cyberpunk orange city',
    tokyonight:'tokyo rain neon japan',
    deepwhale:'ca voi whale ocean blue',
    nighttrain:'tau dem train moon bridge',
    skyislands:'dao bay floating islands clouds',
    equalizer:'song nhac eq neon music',
    leafpulse:'forest eq music green',
  };

  const GLYPHS = ['ascii', 'braille', 'blocks', 'katakana'];
  const SCALES = ['fine', 'normal', 'chunky'];
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let prefs = {
    theme: 'solid:light',
    intensity: 85,
    glassOpacity: 92,
    paused: Boolean(reducedMotion),
    glyphs: 'ascii',
    scale: 'normal',
    favorites: ['solid:light', 'solid:dark', 'clouds', 'aurora', 'sakura', 'matcha'],
  };

  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.theme === 'string') prefs.theme = parsed.theme;
        if (Number.isFinite(parsed.intensity)) prefs.intensity = Math.max(20, Math.min(100, parsed.intensity));
        if (Number.isFinite(parsed.glassOpacity)) prefs.glassOpacity = Math.max(60, Math.min(98, parsed.glassOpacity));
        if (typeof parsed.paused === 'boolean') prefs.paused = parsed.paused;
        if (GLYPHS.includes(parsed.glyphs)) prefs.glyphs = parsed.glyphs;
        if (SCALES.includes(parsed.scale)) prefs.scale = parsed.scale;
        if (Array.isArray(parsed.favorites)) prefs.favorites = parsed.favorites.filter((x) => typeof x === 'string');
      }
    }
  } catch (_) {}

  function savePrefs() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    } catch (_) {}
  }

  // Custom image/video background state (for theme id === 'custom')
  const CUSTOM_DEF_PAL = ['#262b36', '#3d4659', '#61708c', '#8d9cb8', '#c3cee2', '#eef2f9'];
  const customMedia = {
    url: '',
    el: null,
    kind: '',
    name: '',
    mode: 'ascii', // 'ascii' | 'picture'
    palRgb: CUSTOM_DEF_PAL.map(hexToRgb),
    gen: 0,
  };
  let sampleCanvas = null;
  let sampleCtx = null;
  let sampleCacheKey = '';
  let sampleCacheBuf = null;

  function hexToRgb(h) {
    const m = String(h || '').trim().match(/^#?([0-9a-f]{6})$/i);
    if (!m) return [128, 128, 128];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function rgbToHex(r, g, b) {
    return (
      '#' +
      [r, g, b]
        .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'))
        .join('')
    );
  }

  function relLuminance(hex) {
    const [r, g, b] = hexToRgb(hex).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function extractPaletteFromSource(sourceEl) {
    const w = 48;
    const h = 32;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return CUSTOM_DEF_PAL.slice();
    try {
      g.drawImage(sourceEl, 0, 0, w, h);
      const data = g.getImageData(0, 0, w, h).data;
      const bins = new Map();
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue;
        const r = data[i];
        const gr = data[i + 1];
        const b = data[i + 2];
        const key = ((r >> 5) << 6) | ((gr >> 5) << 3) | (b >> 5);
        const cur = bins.get(key) || { r: 0, g: 0, b: 0, n: 0 };
        cur.r += r;
        cur.g += gr;
        cur.b += b;
        cur.n++;
        bins.set(key, cur);
      }
      const sorted = [...bins.values()]
        .map((e) => ({ r: e.r / e.n, g: e.g / e.n, b: e.b / e.n, n: e.n }))
        .sort((a, b) => b.n - a.n);
      const picked = [];
      for (const cl of sorted) {
        if (picked.length >= 6) break;
        if (picked.every((p) => Math.hypot(p.r - cl.r, p.g - cl.g, p.b - cl.b) > 36)) picked.push(cl);
      }
      for (const cl of sorted) {
        if (picked.length >= 6) break;
        if (!picked.includes(cl)) picked.push(cl);
      }
      while (picked.length < 6) picked.push({ r: 130, g: 145, b: 170 });
      picked.sort((a, b) => 0.2126 * a.r + 0.7152 * a.g + 0.0722 * a.b - (0.2126 * b.r + 0.7152 * b.g + 0.0722 * b.b));
      return picked.map((p) => rgbToHex(p.r, p.g, p.b));
    } catch (_) {
      return CUSTOM_DEF_PAL.slice();
    }
  }

  globalThis.__agyCustomSample = function sampleCustomGrid(cols, rows, cellAspect) {
    const el = customMedia.el;
    if (!el || !customMedia.url || cols <= 0 || rows <= 0) return null;
    const isVid = customMedia.kind === 'video';
    const sw = isVid ? el.videoWidth : el.naturalWidth;
    const sh = isVid ? el.videoHeight : el.naturalHeight;
    if (!sw || !sh) return null;
    const key = cols + '|' + rows + '|' + customMedia.gen;
    if (!isVid && sampleCacheKey === key && sampleCacheBuf) return sampleCacheBuf;
    if (!sampleCanvas) {
      sampleCanvas = document.createElement('canvas');
      sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!sampleCtx) return null;
    if (sampleCanvas.width !== cols || sampleCanvas.height !== rows) {
      sampleCanvas.width = cols;
      sampleCanvas.height = rows;
    }
    const targetAspect = (cols * (cellAspect || 0.66)) / rows;
    const srcAspect = sw / sh;
    let sx = 0;
    let sy = 0;
    let cw = sw;
    let ch = sh;
    if (srcAspect > targetAspect) {
      cw = sh * targetAspect;
      sx = (sw - cw) / 2;
    } else {
      ch = sw / targetAspect;
      sy = (sh - ch) / 2;
    }
    try {
      sampleCtx.drawImage(el, sx, sy, cw, ch, 0, 0, cols, rows);
      const px = sampleCtx.getImageData(0, 0, cols, rows).data;
      const n = cols * rows;
      if (!sampleCacheBuf || sampleCacheBuf.cols !== cols || sampleCacheBuf.rows !== rows) {
        sampleCacheBuf = { cols, rows, lum: new Float32Array(n), idx: new Uint8Array(n) };
      }
      const { lum, idx } = sampleCacheBuf;
      const pal = customMedia.palRgb;
      for (let p = 0, o = 0; p < n; p++, o += 4) {
        const r = px[o];
        const g = px[o + 1];
        const b = px[o + 2];
        lum[p] = Math.min(1, Math.max(0.08, ((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255) * 1.12));
        let best = 0;
        let bd = 1e9;
        for (let k = 0; k < pal.length; k++) {
          const dr = r - pal[k][0];
          const dg = g - pal[k][1];
          const db = b - pal[k][2];
          const d = dr * dr + dg * dg + db * db;
          if (d < bd) {
            bd = d;
            best = k;
          }
        }
        idx[p] = best;
      }
      if (!isVid) sampleCacheKey = key;
      return sampleCacheBuf;
    } catch (_) {
      return null;
    }
  };

  // Fixed Canvas + Picture Backdrop setup
  const bgCanvas = document.createElement('canvas');
  bgCanvas.id = 'asciiWallpaperCanvas';
  bgCanvas.setAttribute('aria-hidden', 'true');
  document.body.prepend(bgCanvas);
  const bgCtx = bgCanvas.getContext('2d', { alpha: false });

  const mediaBackdrop = document.createElement('div');
  mediaBackdrop.id = 'asciiCustomBackdrop';
  mediaBackdrop.className = 'hidden';
  document.body.prepend(mediaBackdrop);

  let sceneW = 0;
  let sceneH = 0;
  let rafId = 0;
  let lastFrameAt = 0;
  let animTime = 12.5; // Start at nice warm phase so scenes look full immediately
  let crawlActive = false;
  let energy = 0;
  let pulse = 0;
  let drawerOpen = false;
  let previewRafId = 0;
  let lastPreviewTick = -1;
  let currentFilter = 'all';
  const collapsedSecs = new Set(); // Expanded by default for fast browsing

  function isSolidTheme(id) {
    return String(id || '').startsWith('solid:');
  }

  function findAsciiTheme(id) {
    return ASCII_THEMES.find((t) => t.id === id) || null;
  }

  function findSolidTheme(id) {
    return SOLID_THEMES.find((t) => t.id === id) || null;
  }

  function getActiveThemeMeta() {
    if (isSolidTheme(prefs.theme)) {
      return findSolidTheme(prefs.theme) || SOLID_THEMES[0];
    }
    return findAsciiTheme(prefs.theme) || findAsciiTheme('aurora');
  }

  function resizeCanvas() {
    const w = Math.max(320, window.innerWidth || document.documentElement.clientWidth || 1280);
    const h = Math.max(240, window.innerHeight || document.documentElement.clientHeight || 800);
    const dpr = Math.min(window.devicePixelRatio || 1, 1.35);
    sceneW = w;
    sceneH = h;
    bgCanvas.width = Math.round(w * dpr);
    bgCanvas.height = Math.round(h * dpr);
    bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function renderMainCanvas() {
    if (typeof drawAsciiScene !== 'function') return;
    if (isSolidTheme(prefs.theme)) return;
    const t = findAsciiTheme(prefs.theme);
    if (!t) return;
    if (t.id === 'custom' && customMedia.url && customMedia.mode === 'picture') return;
    if (!sceneW || !sceneH) resizeCanvas();
    const strength = 0.35 + (0.65 * prefs.intensity) / 100;
    drawAsciiScene(bgCtx, sceneW, sceneH, t, animTime, strength, null, {
      energy,
      pulse,
      glyphs: prefs.glyphs,
      scale: prefs.scale,
    });
  }

  function shouldAnimate() {
    if (document.hidden) return false;
    if (isSolidTheme(prefs.theme)) return false;
    if (prefs.theme === 'custom' && customMedia.url && customMedia.mode === 'picture') return false;
    return !prefs.paused || pulse > 0.01;
  }

  function scheduleLoop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (customMedia.el && customMedia.kind === 'video') {
      if (!document.hidden && !prefs.paused && prefs.theme === 'custom') {
        customMedia.el.play().catch(() => {});
      } else {
        try { customMedia.el.pause(); } catch (_) {}
      }
    }
    if (shouldAnimate()) {
      lastFrameAt = performance.now();
      rafId = requestAnimationFrame(tick);
    }
  }

  function tick(now) {
    rafId = 0;
    if (!shouldAnimate()) return;
    const elapsed = now - lastFrameAt;
    // Cap cleanly at ~28 FPS (35ms) so main thread stays 100% responsive for 6,500-row table
    if (elapsed >= 35) {
      const dt = Math.min(elapsed / 1000, 0.25);
      lastFrameAt = now;
      const targetEnergy = crawlActive ? 1 : 0;
      energy += (targetEnergy - energy) * Math.min(1, dt * (targetEnergy ? 1.4 : 0.7));
      if (energy < 0.003) energy = 0;
      pulse = Math.max(0, pulse - dt / 1.8);
      animTime += dt * (1 + 0.75 * energy);
      renderMainCanvas();

      // Gently animate active card thumbnail at 4 FPS when drawer is open
      if (drawerOpen && Math.floor(animTime * 4) !== lastPreviewTick) {
        lastPreviewTick = Math.floor(animTime * 4);
        const activeCv = drawerEl?.querySelector(`.aw-card[data-theme-id="${prefs.theme}"] canvas`);
        const t = findAsciiTheme(prefs.theme);
        if (activeCv && t) drawCardPreview(activeCv, t);
      }
    }
    if (shouldAnimate()) {
      rafId = requestAnimationFrame(tick);
    }
  }

  const INLINE_VARS = [
    '--ascii-sky',
    '--bg',
    '--surface',
    '--surface-2',
    '--surface-hover',
    '--border',
    '--border-subtle',
    '--text',
    '--muted',
    '--primary',
    '--primary-hover',
    '--primary-fg',
    '--ring',
    '--card-opacity',
  ];

  function applyCurrentTheme() {
    const root = document.documentElement;
    const labelEl = document.getElementById('themeCurrentLabel');
    const dotEl = document.querySelector('#themeToggleBtn .theme-dot');

    if (isSolidTheme(prefs.theme)) {
      const st = findSolidTheme(prefs.theme) || SOLID_THEMES[0];
      prefs.theme = st.id;
      root.removeAttribute('data-ascii-active');
      INLINE_VARS.forEach((v) => root.style.removeProperty(v));
      root.setAttribute('data-theme', st.solidKey);
      localStorage.setItem('sg_theme', st.solidKey);
      bgCanvas.classList.add('hidden');
      mediaBackdrop.classList.add('hidden');
      if (labelEl) labelEl.textContent = st.name;
      if (dotEl) dotEl.style.background = st.accent;
      scheduleLoop();
      syncDrawerState();
      savePrefs();
      return;
    }

    const t = findAsciiTheme(prefs.theme) || findAsciiTheme('aurora');
    prefs.theme = t.id;
    root.setAttribute('data-ascii-active', '1');
    root.setAttribute('data-theme', t.light ? 'light' : 'dark');

    // Compute WCAG contrast-safe foreground for primary buttons
    const accLum = relLuminance(t.accent);
    const primaryFg = accLum > 0.46 ? '#081018' : '#ffffff';

    root.style.setProperty('--ascii-sky', t.sky);
    root.style.setProperty('--bg', 'transparent');
    root.style.setProperty('--surface', t.panel);
    root.style.setProperty('--surface-2', t.card);
    root.style.setProperty('--surface-hover', `color-mix(in srgb, ${t.fg} 7%, ${t.panel})`);
    root.style.setProperty('--border', t.border);
    root.style.setProperty('--border-subtle', `color-mix(in srgb, ${t.border} 60%, ${t.panel})`);
    root.style.setProperty('--text', t.fg);
    root.style.setProperty('--muted', t.muted);
    root.style.setProperty('--primary', t.accent);
    root.style.setProperty('--primary-hover', `color-mix(in srgb, ${t.accent} 84%, ${t.light ? '#000000' : '#ffffff'})`);
    root.style.setProperty('--primary-fg', primaryFg);
    root.style.setProperty('--ring', `color-mix(in srgb, ${t.accent} 35%, transparent)`);
    root.style.setProperty('--card-opacity', `${prefs.glassOpacity}%`);

    const isPicMode = t.id === 'custom' && Boolean(customMedia.url && customMedia.el) && customMedia.mode === 'picture';
    bgCanvas.classList.toggle('hidden', isPicMode);
    mediaBackdrop.classList.toggle('hidden', !isPicMode);

    if (labelEl) labelEl.textContent = `✦ ${t.name}`;
    if (dotEl) dotEl.style.background = t.accent;

    resizeCanvas();
    renderMainCanvas();
    scheduleLoop();
    syncDrawerState();
    savePrefs();
  }

  // ==========================================================================
  // SLIDE-OVER THEME STUDIO DRAWER UI (118 THEMES)
  // ==========================================================================
  let drawerEl = null;
  let fileInputEl = null;

  function drawCardPreview(cv, t) {
    if (typeof drawAsciiScene !== 'function') return;
    const g = cv.getContext('2d');
    if (!g) return;
    if (t.id === 'custom' && customMedia.url && customMedia.el && customMedia.mode === 'picture') {
      try {
        g.drawImage(customMedia.el, 0, 0, cv.width, cv.height);
        cv.dataset.renderedGlyph = prefs.glyphs + ':pic';
        return;
      } catch (_) {}
    }
    drawAsciiScene(g, cv.width, cv.height, t, animTime, 1, null, { glyphs: prefs.glyphs });
    cv.dataset.renderedGlyph = prefs.glyphs;
  }

  function queueVisiblePreviews(forceAll) {
    if (!drawerEl || !drawerOpen) return;
    if (previewRafId) {
      cancelAnimationFrame(previewRafId);
      previewRafId = 0;
    }
    const cards = [...drawerEl.querySelectorAll('.aw-card[data-ascii="1"]:not(.hidden)')];
    const queue = [];
    for (const card of cards) {
      const cv = card.querySelector('canvas');
      if (!cv) continue;
      if (!forceAll && cv.dataset.renderedGlyph === prefs.glyphs) continue;
      const t = findAsciiTheme(card.dataset.themeId);
      if (!t) continue;
      if (t.id === prefs.theme) drawCardPreview(cv, t);
      else queue.push([cv, t]);
    }
    if (!queue.length) return;
    let idx = 0;
    function step() {
      previewRafId = 0;
      if (!drawerOpen || document.hidden) return;
      for (let k = 0; k < 6 && idx < queue.length; k++, idx++) {
        const [cv, t] = queue[idx];
        drawCardPreview(cv, t);
      }
      if (idx < queue.length) {
        previewRafId = requestAnimationFrame(step);
      }
    }
    previewRafId = requestAnimationFrame(step);
  }

  function isFav(id) {
    return prefs.favorites.includes(id);
  }

  function toggleFav(id) {
    const i = prefs.favorites.indexOf(id);
    if (i >= 0) prefs.favorites.splice(i, 1);
    else prefs.favorites.push(id);
    savePrefs();
    syncDrawerState();
    if (currentFilter === 'fav') applyDrawerFilter();
  }

  function buildDrawer() {
    if (drawerEl) return;

    drawerEl = document.createElement('aside');
    drawerEl.id = 'asciiThemeDrawer';
    drawerEl.className = 'aw-drawer hidden';
    drawerEl.innerHTML = `
      <div class="aw-head">
        <div class="aw-title-wrap">
          <strong>Theme Studio</strong>
          <span class="aw-count">${ASCII_THEMES.length + SOLID_THEMES.length} themes</span>
        </div>
        <div class="aw-head-actions">
          <button type="button" id="awBtnPause" class="btn btn-ghost btn-sm" title="Tạm dừng / Chạy hiệu ứng chuyển động">⏸ Tạm dừng</button>
          <button type="button" id="awBtnSolidOff" class="btn btn-ghost btn-sm" title="Tắt nền ASCII động, về giao diện Sáng Chuẩn 0% CPU">⚡ Tắt động</button>
          <button type="button" id="awBtnClose" class="btn btn-ghost btn-sm" title="Đóng (Esc)">✕</button>
        </div>
      </div>

      <div class="aw-now-bar">
        <span class="aw-now-dot" id="awNowDot"></span>
        <span class="aw-now-name" id="awNowName">Aurora</span>
        <span class="aw-now-kind" id="awNowKind">ASCII Động · Tối</span>
        <button type="button" id="awNowFavBtn" class="aw-star-btn" title="Đánh dấu Yêu thích">★</button>
      </div>

      <div class="aw-search-row">
        <input type="search" id="awSearchInput" placeholder="Tìm 118 themes: Aurora, Koi, Sakura, Matrix, Mars, Catnap..." spellcheck="false" />
        <button type="button" id="awBtnShuffle" class="btn btn-ghost btn-sm" title="Chọn ngẫu nhiên 1 giao diện">🎲 Ngẫu nhiên</button>
      </div>

      <div class="aw-filter-tabs" id="awFilterTabs">
        <button type="button" class="aw-ftab active" data-filter="all">Tất cả</button>
        <button type="button" class="aw-ftab" data-filter="fav">★ Thích</button>
        <button type="button" class="aw-ftab" data-filter="dark">Tối</button>
        <button type="button" class="aw-ftab" data-filter="light">Sáng</button>
        <button type="button" class="aw-ftab" data-filter="solid">⚡ Tĩnh (8)</button>
      </div>

      <div id="awCustomUploadBar" class="aw-custom-bar hidden">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
          <span id="awCustomFileName" style="font-size:11.5px;font-weight:600;">🖼 Tải ảnh (PNG/JPG/GIF) hoặc Video (MP4/WEBM) làm nền:</span>
          <div style="display:flex;gap:5px;">
            <button type="button" id="awBtnPickMedia" class="btn btn-primary btn-sm">Chọn Ảnh/Video</button>
            <button type="button" id="awBtnToggleMediaMode" class="btn btn-ghost btn-sm hidden">Chế độ: ASCII</button>
          </div>
        </div>
        <input type="file" id="awMediaFileInput" accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm" class="hidden" />
      </div>

      <div class="aw-grid-scroll" id="awGridScroll"></div>

      <div class="aw-Controls">
        <div class="aw-ctrl-row">
          <label>Độ rõ nền <span id="awValIntensity">${prefs.intensity}%</span></label>
          <input type="range" id="awRangeIntensity" min="20" max="100" step="2" value="${prefs.intensity}" />
        </div>
        <div class="aw-ctrl-row">
          <label title="Tăng lên 92-96% nếu muốn bảng sản phẩm đặc hơn, giảm xuống 70% để nhìn rõ nền ASCII phía sau">Độ đục bảng <span id="awValGlass">${prefs.glassOpacity}%</span></label>
          <input type="range" id="awRangeGlass" min="60" max="98" step="2" value="${prefs.glassOpacity}" />
        </div>
        <div class="aw-ctrl-row aw-ctrl-selects">
          <label>Ký tự
            <select id="awSelGlyphs">
              <option value="ascii">ASCII chuẩn</option>
              <option value="braille">Braille mịn</option>
              <option value="blocks">Khối Blocks</option>
              <option value="katakana">Katakana (Matrix)</option>
            </select>
          </label>
          <label>Mật độ
            <select id="awSelScale">
              <option value="fine">Mịn (Fine)</option>
              <option value="normal">Chuẩn</option>
              <option value="chunky">Chữ To</option>
            </select>
          </label>
        </div>
      </div>
    `;

    document.body.appendChild(drawerEl);
    fileInputEl = drawerEl.querySelector('#awMediaFileInput');

    const scrollBox = drawerEl.querySelector('#awGridScroll');

    // Build categorized sections
    const bySec = new Map(SEC_DEFS.map(([sid]) => [sid, []]));
    for (const st of SOLID_THEMES) {
      bySec.get('solid').push({ kind: 'solid', item: st });
    }
    for (const at of ASCII_THEMES) {
      const cat = THEME_CAT_MAP[at.id] || 'scenes';
      (bySec.get(cat) || bySec.get('scenes')).push({ kind: 'ascii', item: at });
    }

    for (const [sid, secTitle] of SEC_DEFS) {
      const entries = bySec.get(sid) || [];
      if (!entries.length) continue;

      const secHeader = document.createElement('button');
      secHeader.type = 'button';
      secHeader.className = 'aw-sec-head';
      secHeader.dataset.sec = sid;
      secHeader.innerHTML = `
        <span class="aw-sec-chev">▾</span>
        <span>${secTitle}</span>
        <span class="aw-sec-line"></span>
        <span class="aw-sec-cnt">${entries.length}</span>
      `;
      secHeader.addEventListener('click', () => {
        if (collapsedSecs.has(sid)) collapsedSecs.delete(sid);
        else collapsedSecs.add(sid);
        applyDrawerFilter();
      });
      scrollBox.appendChild(secHeader);

      for (const entry of entries) {
        const t = entry.item;
        const card = document.createElement('div');
        card.className = 'aw-card';
        card.tabIndex = 0;
        card.dataset.themeId = t.id;
        card.dataset.sec = sid;
        card.dataset.light = t.light ? '1' : '0';
        card.dataset.ascii = entry.kind === 'ascii' ? '1' : '0';

        if (entry.kind === 'solid') {
          card.innerHTML = `
            <div class="aw-solid-preview" style="background:${t.bg};border-color:${t.accent}55;">
              <span class="aw-solid-pill" style="background:${t.accent};">0% CPU</span>
            </div>
            <div class="aw-card-meta">
              <span class="aw-card-title">${t.name}</span>
              <span class="aw-card-tag">${t.light ? 'Tĩnh · Sáng' : 'Tĩnh · Tối'}</span>
            </div>
            <button type="button" class="aw-card-fav" data-fav="${t.id}" title="Yêu thích">★</button>
          `;
        } else {
          card.innerHTML = `
            <canvas class="aw-preview-cv" width="152" height="92"></canvas>
            <div class="aw-card-meta">
              <span class="aw-card-title">${t.name}</span>
              <span class="aw-card-tag">${t.id === 'custom' ? 'Tải lên' : t.light ? 'Sáng' : 'Tối'}</span>
            </div>
            <button type="button" class="aw-card-fav" data-fav="${t.id}" title="Yêu thích">★</button>
          `;
        }

        card.addEventListener('click', (e) => {
          const favBtn = e.target.closest('.aw-card-fav');
          if (favBtn) {
            e.stopPropagation();
            toggleFav(t.id);
            return;
          }
          prefs.theme = t.id;
          applyCurrentTheme();
          if (t.id === 'custom' && !customMedia.url) {
            fileInputEl?.click();
          }
        });

        card.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            prefs.theme = t.id;
            applyCurrentTheme();
          }
        });

        scrollBox.appendChild(card);
      }
    }

    const emptyMsg = document.createElement('div');
    emptyMsg.id = 'awEmptyMsg';
    emptyMsg.className = 'aw-empty hidden';
    emptyMsg.textContent = 'Không tìm thấy giao diện phù hợp.';
    scrollBox.appendChild(emptyMsg);

    // Wire Drawer Controls
    drawerEl.querySelector('#awBtnClose').addEventListener('click', () => toggleDrawer(false));
    drawerEl.querySelector('#awBtnPause').addEventListener('click', () => {
      prefs.paused = !prefs.paused;
      savePrefs();
      syncDrawerState();
      scheduleLoop();
    });
    drawerEl.querySelector('#awBtnSolidOff').addEventListener('click', () => {
      prefs.theme = 'solid:light';
      applyCurrentTheme();
    });
    drawerEl.querySelector('#awNowFavBtn').addEventListener('click', () => toggleFav(prefs.theme));

    const searchInput = drawerEl.querySelector('#awSearchInput');
    searchInput.addEventListener('input', applyDrawerFilter);

    drawerEl.querySelector('#awBtnShuffle').addEventListener('click', () => {
      const visibleCards = [...scrollBox.querySelectorAll('.aw-card:not(.hidden)')]
        .map((c) => c.dataset.themeId)
        .filter((id) => id !== prefs.theme && id !== 'custom');
      const pool = visibleCards.length ? visibleCards : ASCII_THEMES.filter((x) => x.id !== 'custom').map((x) => x.id);
      const pick = pool[Math.floor(Math.random() * pool.length)];
      if (pick) {
        prefs.theme = pick;
        applyCurrentTheme();
        scrollBox.querySelector(`.aw-card[data-theme-id="${CSS.escape(pick)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    });

    drawerEl.querySelector('#awFilterTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.aw-ftab');
      if (!btn) return;
      currentFilter = btn.dataset.filter;
      drawerEl.querySelectorAll('.aw-ftab').forEach((b) => b.classList.toggle('active', b === btn));
      applyDrawerFilter();
    });

    // Custom Media Upload handlers
    drawerEl.querySelector('#awBtnPickMedia').addEventListener('click', () => fileInputEl?.click());
    drawerEl.querySelector('#awBtnToggleMediaMode').addEventListener('click', () => {
      customMedia.mode = customMedia.mode === 'ascii' ? 'picture' : 'ascii';
      applyCurrentTheme();
      queueVisiblePreviews(true);
    });

    fileInputEl.addEventListener('change', () => {
      const file = fileInputEl.files && fileInputEl.files[0];
      if (!file) return;
      const isVid = file.type.startsWith('video/');
      const url = URL.createObjectURL(file);
      const finishLoad = (el) => {
        if (customMedia.url) {
          try { URL.revokeObjectURL(customMedia.url); } catch (_) {}
        }
        customMedia.el?.remove?.();
        customMedia.url = url;
        customMedia.el = el;
        customMedia.kind = isVid ? 'video' : 'image';
        customMedia.name = file.name;
        customMedia.gen++;
        sampleCacheKey = '';

        const pal = extractPaletteFromSource(el);
        customMedia.palRgb = pal.map(hexToRgb);
        if (typeof drawAsciiScene === 'function' && typeof drawAsciiScene.setCustomPalette === 'function') {
          drawAsciiScene.setCustomPalette(pal);
        }
        const customObj = findAsciiTheme('custom');
        if (customObj && pal.length >= 6) {
          customObj.accent = pal[4];
          customObj.border = pal[2];
        }

        mediaBackdrop.innerHTML = '';
        Object.assign(el.style, { width: '100%', height: '100%', objectFit: 'cover', display: 'block' });
        mediaBackdrop.appendChild(el);

        prefs.theme = 'custom';
        applyCurrentTheme();
        queueVisiblePreviews(true);
      };

      if (isVid) {
        const v = document.createElement('video');
        v.muted = true;
        v.loop = true;
        v.playsInline = true;
        v.autoplay = true;
        v.onloadeddata = () => finishLoad(v);
        v.src = url;
      } else {
        const img = new Image();
        img.onload = () => finishLoad(img);
        img.src = url;
      }
    });

    // Tuning sliders & selects
    const rangeIntensity = drawerEl.querySelector('#awRangeIntensity');
    rangeIntensity.addEventListener('input', () => {
      prefs.intensity = Number(rangeIntensity.value);
      drawerEl.querySelector('#awValIntensity').textContent = `${prefs.intensity}%`;
      renderMainCanvas();
    });
    rangeIntensity.addEventListener('change', savePrefs);

    const rangeGlass = drawerEl.querySelector('#awRangeGlass');
    rangeGlass.addEventListener('input', () => {
      prefs.glassOpacity = Number(rangeGlass.value);
      drawerEl.querySelector('#awValGlass').textContent = `${prefs.glassOpacity}%`;
      if (!isSolidTheme(prefs.theme)) {
        document.documentElement.style.setProperty('--card-opacity', `${prefs.glassOpacity}%`);
      }
    });
    rangeGlass.addEventListener('change', savePrefs);

    const selGlyphs = drawerEl.querySelector('#awSelGlyphs');
    selGlyphs.value = prefs.glyphs;
    selGlyphs.addEventListener('change', () => {
      prefs.glyphs = selGlyphs.value;
      savePrefs();
      renderMainCanvas();
      queueVisiblePreviews(true);
    });

    const selScale = drawerEl.querySelector('#awSelScale');
    selScale.value = prefs.scale;
    selScale.addEventListener('change', () => {
      prefs.scale = selScale.value;
      savePrefs();
      renderMainCanvas();
    });
  }

  function applyDrawerFilter() {
    if (!drawerEl) return;
    const q = (drawerEl.querySelector('#awSearchInput')?.value || '').trim().toLowerCase();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const scrollBox = drawerEl.querySelector('#awGridScroll');
    let totalShown = 0;

    for (const [sid, secTitle] of SEC_DEFS) {
      const head = scrollBox.querySelector(`.aw-sec-head[data-sec="${sid}"]`);
      const cards = [...scrollBox.querySelectorAll(`.aw-card[data-sec="${sid}"]`)];
      if (!head) continue;
      const isCollapsed = !q && currentFilter !== 'fav' && collapsedSecs.has(sid);
      let secMatches = 0;

      for (const card of cards) {
        const id = card.dataset.themeId;
        const isLight = card.dataset.light === '1';
        const isSolid = card.dataset.ascii === '0';
        const meta = isSolid ? findSolidTheme(id) : findAsciiTheme(id);
        const fav = isFav(id);

        let filterOk = true;
        if (currentFilter === 'fav') filterOk = fav;
        else if (currentFilter === 'dark') filterOk = !isLight;
        else if (currentFilter === 'light') filterOk = isLight;
        else if (currentFilter === 'solid') filterOk = isSolid;

        let searchOk = true;
        if (terms.length && meta) {
          const hay = `${meta.name} ${id} ${secTitle} ${isLight ? 'light sang' : 'dark toi'} ${THEME_TAGS[id] || ''}`.toLowerCase();
          searchOk = terms.every((w) => hay.includes(w));
        }

        const match = filterOk && searchOk;
        if (match) secMatches++;
        card.classList.toggle('hidden', !match || isCollapsed);
        if (match && !isCollapsed) totalShown++;
      }

      head.classList.toggle('hidden', secMatches === 0);
      head.querySelector('.aw-sec-chev').textContent = isCollapsed ? '▸' : '▾';
      head.querySelector('.aw-sec-cnt').textContent = String(secMatches);
      if (secMatches > 0 && isCollapsed) totalShown += secMatches;
    }

    drawerEl.querySelector('#awEmptyMsg')?.classList.toggle('hidden', totalShown > 0);
    queueVisiblePreviews(false);
  }

  function syncDrawerState() {
    if (!drawerEl) return;
    const solid = isSolidTheme(prefs.theme);
    const meta = getActiveThemeMeta();

    drawerEl.querySelector('#awNowDot').style.background = meta.accent || '#38bdf8';
    drawerEl.querySelector('#awNowName').textContent = meta.name;
    drawerEl.querySelector('#awNowKind').textContent = solid
      ? `Màu Tĩnh 0% CPU · ${meta.light ? 'Sáng' : 'Tối'}`
      : `ASCII Động · ${meta.light ? 'Sáng' : 'Tối'}${prefs.paused ? ' (Đang dừng)' : ''}`;

    const nowFavBtn = drawerEl.querySelector('#awNowFavBtn');
    nowFavBtn.classList.toggle('active', isFav(prefs.theme));

    const pauseBtn = drawerEl.querySelector('#awBtnPause');
    pauseBtn.textContent = prefs.paused ? '▶ Chạy động' : '⏸ Tạm dừng';
    pauseBtn.disabled = solid;

    const customBar = drawerEl.querySelector('#awCustomUploadBar');
    customBar.classList.toggle('hidden', prefs.theme !== 'custom' && !customMedia.url);
    const modeBtn = drawerEl.querySelector('#awBtnToggleMediaMode');
    if (customMedia.url) {
      drawerEl.querySelector('#awCustomFileName').textContent = `🖼 Đang dùng: ${customMedia.name}`;
      modeBtn.classList.remove('hidden');
      modeBtn.textContent = customMedia.mode === 'ascii' ? 'Chế độ: Chữ ASCII' : 'Chế độ: Ảnh Gốc';
    }

    drawerEl.querySelectorAll('.aw-card').forEach((c) => {
      const id = c.dataset.themeId;
      c.classList.toggle('active', id === prefs.theme);
      c.querySelector('.aw-card-fav')?.classList.toggle('active', isFav(id));
    });
  }

  function toggleDrawer(force) {
    buildDrawer();
    drawerOpen = typeof force === 'boolean' ? force : !drawerOpen;
    drawerEl.classList.toggle('hidden', !drawerOpen);
    if (drawerOpen) {
      syncDrawerState();
      applyDrawerFilter();
      queueVisiblePreviews(false);
    } else if (previewRafId) {
      cancelAnimationFrame(previewRafId);
      previewRafId = 0;
    }
  }

  // Global Listeners
  window.addEventListener('resize', () => {
    if (!isSolidTheme(prefs.theme)) {
      resizeCanvas();
      renderMainCanvas();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !isSolidTheme(prefs.theme)) {
      renderMainCanvas();
    }
    scheduleLoop();
  });

  document.addEventListener('mousedown', (e) => {
    if (!drawerOpen || !drawerEl) return;
    const toggleBtn = document.getElementById('themeToggleBtn');
    if (drawerEl.contains(e.target) || toggleBtn?.contains(e.target)) return;
    toggleDrawer(false);
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.altKey && e.code === 'KeyW') {
      e.preventDefault();
      toggleDrawer();
      return;
    }
    if (e.key === 'Escape' && drawerOpen) {
      toggleDrawer(false);
    }
  });

  // Bind topbar button
  const topBtn = document.getElementById('themeToggleBtn');
  if (topBtn) {
    topBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleDrawer();
    });
  }

  // Expose API so app.js can notify crawl state & trigger theme selection
  window.SGThemeStudio = {
    open: () => toggleDrawer(true),
    close: () => toggleDrawer(false),
    toggle: () => toggleDrawer(),
    select: (id) => {
      prefs.theme = id;
      applyCurrentTheme();
    },
    setCrawling: (running) => {
      const next = Boolean(running);
      if (crawlActive && !next) {
        pulse = 1; // Celebratory ripple when Shopee SG crawl finishes
      }
      crawlActive = next;
      scheduleLoop();
    },
  };

  // Boot initial theme immediately
  applyCurrentTheme();
})();
