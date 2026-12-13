import './guard'
import { greet } from './greet'
let calls = 0
export const guarded = (n: string) => `${greet(n)}#${++calls}`
