import { mountStage } from '../gl/stage';
import { createHero } from './scene';
import { startHome } from './home';

startHome({ mountStage, createHero });
