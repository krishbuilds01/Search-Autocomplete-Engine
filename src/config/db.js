const mongoose = require('mongoose');

let connecting = null;

const connectDB = () => {
  if (mongoose.connection.readyState === 1) return Promise.resolve(mongoose.connection);
  if (!connecting) {
    connecting = mongoose
      .connect(process.env.MONGO_URI || 'mongodb://localhost:27017/autocomplete_db', {
        serverSelectionTimeoutMS: 5000
      })
      .then((conn) => {
        console.log(`MongoDB Connected: ${conn.connection.host}`);
        return conn.connection;
      })
      .catch((error) => {
        connecting = null;
        throw error;
      });
  }
  return connecting;
};

module.exports = connectDB;
