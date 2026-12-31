// 作为入口文件的第一个 import，确保 .env 在其它模块读取 process.env 之前加载
import path from 'path';
import dotenv from 'dotenv';
import { ROOT } from './paths.js';

dotenv.config({ path: path.join(ROOT, '.env') });
