import userRouter from "../modules/user";
import uploadRouter from "../modules/upload"
import downloadRouter from "../modules/download"
import express from 'express'
import cors from 'cors'


const app = express();
app.use(cors())
app.use(express.json());

app.use('/api/v1/user', userRouter);
app.use('/api/v1/upload', uploadRouter)
app.use('/api/v1/download', downloadRouter)


app.listen(3000, () => console.log('Server running on port 3000'));